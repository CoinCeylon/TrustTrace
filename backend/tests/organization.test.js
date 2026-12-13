const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

require("dotenv").config = () => ({ parsed: {} });
process.env.JWT_SECRET = process.env.JWT_SECRET || "offline-organization-test-secret";

const {
    authenticateToken,
    createRoleAuthorizer
} = require("../src/middleware/auth");
const {
    loadOrganizationContext,
    buildOrganizationContext,
    attachOrganizationContext,
    requireActiveOrganization,
    requireOrganizationAccess,
    canAccessOrganization
} = require("../src/middleware/organization");
const { signUserToken } = require("../src/controllers/authController");

function mockResponse() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        }
    };
}

function runMiddleware(middleware, req) {
    const res = mockResponse();
    let nextCalled = false;
    middleware(req, res, () => {
        nextCalled = true;
    });
    return { res, get nextCalled() { return nextCalled; } };
}

async function runAsyncMiddleware(middleware, req) {
    const res = mockResponse();
    let nextCalled = false;
    await middleware(req, res, () => {
        nextCalled = true;
    });
    return { res, get nextCalled() { return nextCalled; } };
}

test("organization context resolves a valid active membership", async () => {
    const db = {
        async query() {
            return [[{
                id: 10,
                name: "Producer One",
                email: "producer@example.test",
                role: "PRODUCER",
                organization: "Org One",
                organization_id: 101,
                organization_record_id: 101,
                organization_name: "Org One",
                organization_status: "ACTIVE",
                org_type: "PRODUCER",
                member_role: "PRODUCER",
                membership_status: "ACTIVE"
            }]];
        }
    };

    const context = await loadOrganizationContext(db, 10);
    assert.equal(context.organizationId, 101);
    assert.equal(context.organizationName, "Org One");
    assert.equal(context.hasActiveMembership, true);
    assert.equal(context.hasActiveOrganization, true);
    assert.equal(context.canUseOrganizationContext, true);
});

test("organization context rejects inactive membership and suspended organization", () => {
    const inactive = buildOrganizationContext({
        id: 11,
        role: "PRODUCER",
        organization: "Org Two",
        organization_id: 102,
        organization_record_id: 102,
        organization_name: "Org Two",
        organization_status: "ACTIVE",
        org_type: "PRODUCER",
        member_role: "PRODUCER",
        membership_status: "INACTIVE"
    });
    assert.equal(inactive.hasActiveMembership, false);
    assert.equal(inactive.canUseOrganizationContext, false);

    const suspended = buildOrganizationContext({
        id: 12,
        role: "PROCESSOR",
        organization: "Org Three",
        organization_id: 103,
        organization_record_id: 103,
        organization_name: "Org Three",
        organization_status: "SUSPENDED",
        org_type: "PROCESSOR",
        member_role: "PROCESSOR",
        membership_status: "ACTIVE"
    });
    assert.equal(suspended.hasActiveOrganization, false);
    assert.equal(suspended.canUseOrganizationContext, false);

    const inactiveReq = { organizationContext: inactive };
    let result = runMiddleware(requireActiveOrganization, inactiveReq);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);

    const suspendedReq = { organizationContext: suspended };
    result = runMiddleware(requireActiveOrganization, suspendedReq);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("organization context handles missing organization and legacy user without organization", () => {
    const missing = buildOrganizationContext({
        id: 13,
        role: "RETAILER",
        organization: "Missing Org",
        organization_id: 104,
        organization_record_id: null,
        organization_name: null,
        organization_status: null,
        org_type: null,
        member_role: null,
        membership_status: null
    });
    assert.equal(missing.hasOrganization, false);
    assert.equal(missing.canUseOrganizationContext, false);

    const legacy = buildOrganizationContext({
        id: 14,
        role: "PRODUCER",
        organization: "Legacy Org",
        organization_id: null,
        organization_record_id: null,
        organization_name: null,
        organization_status: null,
        org_type: null,
        member_role: null,
        membership_status: null
    }, { legacySchema: true });
    assert.equal(legacy.organizationId, null);
    assert.equal(legacy.legacySchema, true);

    const result = runMiddleware(requireActiveOrganization, { organizationContext: legacy });
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("platform ADMIN has cross-organization access while JWT organization claims are ignored", () => {
    const adminContext = buildOrganizationContext({
        id: 1,
        role: "ADMIN",
        organization: "Stale Legacy Org",
        organization_id: null,
        organization_record_id: null,
        organization_name: null,
        organization_status: null,
        org_type: null,
        member_role: null,
        membership_status: null
    });

    assert.equal(adminContext.isPlatformAdmin, true);
    assert.equal(canAccessOrganization(adminContext, 999), true);
    assert.equal(canAccessOrganization(adminContext, null), false);
    assert.equal(canAccessOrganization(adminContext, 0), false);

    const activeReq = {
        organizationContext: adminContext
    };
    const activeResult = runMiddleware(requireActiveOrganization, activeReq);
    assert.equal(activeResult.nextCalled, true);

    const accessMiddleware = requireOrganizationAccess("organizationId");
    const accessResult = runMiddleware(accessMiddleware, {
        organizationContext: adminContext,
        params: { organizationId: "999" }
    });
    assert.equal(accessResult.nextCalled, true);
});

test("cross-organization access is denied for normal active members", () => {
    const memberContext = buildOrganizationContext({
        id: 20,
        role: "PRODUCER",
        organization: "Org A",
        organization_id: 201,
        organization_record_id: 201,
        organization_name: "Org A",
        organization_status: "ACTIVE",
        org_type: "PRODUCER",
        member_role: "PRODUCER",
        membership_status: "ACTIVE"
    });

    assert.equal(canAccessOrganization(memberContext, 201), true);
    assert.equal(canAccessOrganization(memberContext, 202), false);

    const result = runMiddleware(requireOrganizationAccess("organizationId"), {
        organizationContext: memberContext,
        params: { organizationId: "202" }
    });
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("organization attach middleware denies missing users and accepts database-authoritative context", async () => {
    const db = {
        async query() {
            return [[{
                id: 30,
                role: "PROCESSOR",
                organization: "JWT Stale Org",
                organization_id: 301,
                organization_record_id: 301,
                organization_name: "Database Org",
                organization_status: "ACTIVE",
                org_type: "PROCESSOR",
                member_role: "PROCESSOR",
                membership_status: "ACTIVE"
            }]];
        }
    };

    const validReq = { user: { id: 30, organization: "JWT Stale Org", organization_id: 999 } };
    const valid = runMiddleware(attachOrganizationContext(db), validReq);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(valid.res.statusCode === 200, true);
    assert.equal(validReq.organizationContext.organizationId, 301);
    assert.equal(validReq.organizationContext.organizationName, "Database Org");

    const missingUserDb = {
        async query() {
            return [[]];
        }
    };
    const missing = runMiddleware(attachOrganizationContext(missingUserDb), { user: { id: 404 } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(missing.res.statusCode, 401);
});

test("invalid or missing authentication is rejected", () => {
    const missingRes = mockResponse();
    let missingNext = false;
    authenticateToken({ headers: {} }, missingRes, () => { missingNext = true; });
    assert.equal(missingNext, false);
    assert.equal(missingRes.statusCode, 401);

    const invalidRes = mockResponse();
    let invalidNext = false;
    authenticateToken(
        { headers: { authorization: "Bearer invalid.token.value" } },
        invalidRes,
        () => { invalidNext = true; }
    );
    assert.equal(invalidNext, false);
    assert.equal(invalidRes.statusCode, 401);

    const token = jwt.sign({ id: 1, role: "ADMIN" }, process.env.JWT_SECRET);
    const validRes = mockResponse();
    let validNext = false;
    authenticateToken(
        { headers: { authorization: `Bearer ${token}` } },
        validRes,
        () => { validNext = true; }
    );
    assert.equal(validNext, true);

    const legacyRoleToken = jwt.sign({ id: 2, role: "LEGACY_ROLE" }, process.env.JWT_SECRET);
    const legacyRoleRes = mockResponse();
    let legacyRoleNext = false;
    authenticateToken(
        { headers: { authorization: `Bearer ${legacyRoleToken}` } },
        legacyRoleRes,
        () => { legacyRoleNext = true; }
    );
    assert.equal(legacyRoleNext, true);
});

test("role authorization uses database role and denies stale JWT privilege claims", async () => {
    let queryCount = 0;
    const db = {
        async query(_sql, params) {
            queryCount++;
            assert.deepEqual(params, [40]);
            return [[{
                id: 40,
                role: "RETAILER",
                organization: "Current Org",
                organization_id: null,
                organization_record_id: null,
                organization_name: null,
                organization_status: null,
                org_type: null,
                member_role: null,
                membership_status: null
            }]];
        }
    };

    const req = { user: { id: 40, role: "ADMIN", organization: "Stale Org", organization_id: 999 } };
    const result = await runAsyncMiddleware(createRoleAuthorizer(db)("ADMIN"), req);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
    assert.equal(req.user.role, "RETAILER");
    assert.equal(req.user.organization, "Current Org");
    assert.equal(req.user.organization_id, undefined);
    assert.equal(queryCount, 1);
});

test("role authorization grants current database ADMIN despite a stale lower JWT role", async () => {
    const db = {
        async query() {
            return [[{
                id: 41,
                role: "ADMIN",
                organization: "Platform",
                organization_id: null,
                organization_record_id: null,
                organization_name: null,
                organization_status: null,
                org_type: null,
                member_role: null,
                membership_status: null
            }]];
        }
    };

    const req = { user: { id: 41, role: "PRODUCER", organization_id: 900 } };
    const result = await runAsyncMiddleware(createRoleAuthorizer(db)("ADMIN"), req);
    assert.equal(result.nextCalled, true);
    assert.equal(req.user.role, "ADMIN");
    assert.equal(req.user.organization_id, undefined);
});

test("role authorization reuses a matching organization context and denies inactive organization membership", async () => {
    let queryCount = 0;
    const db = {
        async query() {
            queryCount++;
            throw new Error("Should reuse request context");
        }
    };
    const cachedContext = buildOrganizationContext({
        id: 42,
        role: "PRODUCER",
        organization: "Org",
        organization_id: 402,
        organization_record_id: 402,
        organization_name: "Org",
        organization_status: "ACTIVE",
        member_role: "PRODUCER",
        membership_status: "ACTIVE"
    });
    const cachedReq = { user: { id: 42, role: "RETAILER" }, organizationContext: cachedContext };
    const cachedResult = await runAsyncMiddleware(createRoleAuthorizer(db)("PRODUCER"), cachedReq);
    assert.equal(cachedResult.nextCalled, true);
    assert.equal(cachedReq.user.role, "PRODUCER");
    assert.equal(queryCount, 0);

    const inactiveContext = buildOrganizationContext({
        id: 43,
        role: "PRODUCER",
        organization: "Org",
        organization_id: 403,
        organization_record_id: 403,
        organization_name: "Org",
        organization_status: "ACTIVE",
        member_role: "PRODUCER",
        membership_status: "INACTIVE"
    });
    const inactiveReq = { user: { id: 43, role: "ADMIN" }, organizationContext: inactiveContext };
    const inactiveResult = await runAsyncMiddleware(
        createRoleAuthorizer(db)("ADMIN", "PRODUCER"),
        inactiveReq
    );
    assert.equal(inactiveResult.nextCalled, false);
    assert.equal(inactiveResult.res.statusCode, 403);
    assert.equal(queryCount, 0);

    const suspendedContext = buildOrganizationContext({
        id: 44,
        role: "PRODUCER",
        organization: "Suspended Org",
        organization_id: 404,
        organization_record_id: 404,
        organization_name: "Suspended Org",
        organization_status: "SUSPENDED",
        member_role: "PRODUCER",
        membership_status: "ACTIVE"
    });
    const suspendedReq = { user: { id: 44, role: "PRODUCER" }, organizationContext: suspendedContext };
    const suspendedResult = await runAsyncMiddleware(
        createRoleAuthorizer(db)("PRODUCER"),
        suspendedReq
    );
    assert.equal(suspendedResult.nextCalled, false);
    assert.equal(suspendedResult.res.statusCode, 403);
    assert.equal(queryCount, 0);
});

test("role authorization rejects missing accounts and fails closed on context lookup errors", async () => {
    const missingDb = {
        async query() {
            return [[]];
        }
    };
    const missing = await runAsyncMiddleware(
        createRoleAuthorizer(missingDb)("ADMIN"),
        { user: { id: 404, role: "ADMIN" } }
    );
    assert.equal(missing.nextCalled, false);
    assert.equal(missing.res.statusCode, 401);

    const failedDb = {
        async query() {
            throw new Error("offline database");
        }
    };
    const failed = await runAsyncMiddleware(
        createRoleAuthorizer(failedDb)("ADMIN"),
        { user: { id: 405, role: "ADMIN" } }
    );
    assert.equal(failed.nextCalled, false);
    assert.equal(failed.res.statusCode, 503);
});

test("JWT compatibility preserves existing claims and adds safe organization claims", () => {
    const base = {
        id: 50,
        email: "producer@example.test",
        name: "Producer",
        role: "PRODUCER",
        organization: "Org Fifty"
    };
    const token = signUserToken(base);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    assert.equal(decoded.id, base.id);
    assert.equal(decoded.email, base.email);
    assert.equal(decoded.name, base.name);
    assert.equal(decoded.role, base.role);
    assert.equal(decoded.organization, base.organization);

    const safeToken = signUserToken({
        ...base,
        organization_id: 501,
        organization_member_role: "PRODUCER"
    });
    const safeDecoded = jwt.verify(safeToken, process.env.JWT_SECRET);
    assert.equal(safeDecoded.organization_id, 501);
    assert.equal(safeDecoded.organization_member_role, "PRODUCER");
});
