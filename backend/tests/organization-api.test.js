const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const express = require("express");

require("dotenv").config = () => ({ parsed: {} });
process.env.JWT_SECRET = "offline-organization-api-test-secret";

const { pool } = require("../src/config/db");

const state = {
    organizations: [],
    users: [],
    members: [],
    auditLogs: [],
    auditChainHead: "GENESIS",
    nextOrganizationId: 1,
    nextMemberId: 1
};

function resetState() {
    state.organizations = [
        { id: 10, name: "Org Alpha", slug: "org-alpha", org_type: "PRODUCER", status: "ACTIVE", verified: 1 },
        { id: 20, name: "Org Beta", slug: "org-beta", org_type: "PROCESSOR", status: "ACTIVE", verified: 1 }
    ];
    state.users = [
        { id: 1, name: "Platform Admin", email: "admin@example.test", role: "ADMIN", organization_id: null },
        { id: 2, name: "Org Admin", email: "org-admin@example.test", role: "PRODUCER", organization_id: 10 },
        { id: 3, name: "Member", email: "member@example.test", role: "PRODUCER", organization_id: 10 },
        { id: 4, name: "Other Org Admin", email: "other-admin@example.test", role: "PRODUCER", organization_id: 20 },
        { id: 5, name: "Unassigned User", email: "unassigned@example.test", role: "PRODUCER", organization_id: null }
    ];
    state.members = [
        { id: 1, organization_id: 10, user_id: 2, member_role: "ORG_ADMIN", status: "ACTIVE", joined_at: new Date(0) },
        { id: 2, organization_id: 10, user_id: 3, member_role: "PRODUCER", status: "ACTIVE", joined_at: new Date(0) },
        { id: 3, organization_id: 20, user_id: 4, member_role: "ORG_ADMIN", status: "ACTIVE", joined_at: new Date(0) }
    ];
    state.auditLogs = [];
    state.auditChainHead = "GENESIS";
    state.nextOrganizationId = 21;
    state.nextMemberId = 4;
}

function sqlError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

async function mockQuery(sql, params = []) {
    const clean = sql.replace(/\s+/g, " ").trim();

    if (/FROM users u LEFT JOIN organizations o/i.test(clean)) {
        const user = state.users.find((row) => row.id === Number(params[0]));
        if (!user) return [[]];
        const organization = state.organizations.find((row) => row.id === user.organization_id);
        const membership = state.members.find(
            (row) => row.user_id === user.id && row.organization_id === user.organization_id
        );
        return [[{
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            organization: organization?.name || null,
            organization_id: user.organization_id,
            organization_record_id: organization?.id || null,
            organization_name: organization?.name || null,
            organization_status: organization?.status || null,
            org_type: organization?.org_type || null,
            member_role: membership?.member_role || null,
            membership_status: membership?.status || null
        }]];
    }

    if (/^SELECT id, name, email, role, organization_id FROM users WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const user = state.users.find((row) => row.id === Number(params[0]));
        return [user ? [{ ...user }] : []];
    }

    if (/^SELECT id FROM organizations WHERE LOWER\(TRIM\(name\)\) = \? LIMIT 1$/i.test(clean)) {
        const found = state.organizations.filter((row) => row.name.trim().toLowerCase() === params[0]);
        return [found.slice(0, 1).map((row) => ({ id: row.id }))];
    }

    if (/^SELECT id FROM organizations WHERE slug = \? LIMIT 1$/i.test(clean)) {
        const found = state.organizations.filter((row) => row.slug === params[0]);
        return [found.slice(0, 1).map((row) => ({ id: row.id }))];
    }

    if (/^INSERT INTO organizations\b/i.test(clean)) {
        const [name, slug, org_type, country, registration_number, created_by] = params;
        if (state.organizations.some((row) => row.slug === slug)) {
            throw sqlError("ER_DUP_ENTRY", "Duplicate organization slug");
        }
        const row = {
            id: state.nextOrganizationId++,
            name,
            slug,
            org_type,
            country,
            registration_number,
            status: "ACTIVE",
            verified: 1,
            created_by
        };
        state.organizations.push(row);
        return [{ insertId: row.id }];
    }

    if (/^SELECT id, name, status FROM organizations WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const organization = state.organizations.find((row) => row.id === Number(params[0]));
        return [organization ? [{ id: organization.id, name: organization.name, status: organization.status }] : []];
    }

    if (/^SELECT id, name, slug, org_type, country, registration_number, status, verified, created_at, updated_at FROM organizations ORDER BY name, id$/i.test(clean)) {
        return [[...state.organizations].sort((a, b) => a.name.localeCompare(b.name))];
    }

    if (/^SELECT id, name, slug, org_type, country, registration_number, status, verified, created_at, updated_at FROM organizations WHERE id = \?$/i.test(clean)) {
        const organization = state.organizations.find((row) => row.id === Number(params[0]));
        return [organization ? [{ ...organization }] : []];
    }

    if (/^SELECT id, name, slug, org_type, country, registration_number, status, verified, created_at, updated_at FROM organizations WHERE id = \? LIMIT 1$/i.test(clean)) {
        const organization = state.organizations.find((row) => row.id === Number(params[0]));
        return [organization ? [{ ...organization }] : []];
    }

    if (/^SELECT om\.user_id, u\.name, u\.email, u\.role AS user_role, om\.member_role, om\.status, om\.joined_at FROM organization_members om INNER JOIN users u ON u\.id = om\.user_id WHERE om\.organization_id = \? ORDER BY om\.joined_at, om\.user_id$/i.test(clean)) {
        const rows = state.members
            .filter((member) => member.organization_id === Number(params[0]))
            .map((member) => {
                const user = state.users.find((row) => row.id === member.user_id);
                return {
                    user_id: member.user_id,
                    name: user?.name,
                    email: user?.email,
                    user_role: user?.role,
                    member_role: member.member_role,
                    status: member.status,
                    joined_at: member.joined_at
                };
            });
        return [rows];
    }

    if (/^SELECT organization_id FROM organization_members WHERE user_id = \? AND organization_id <> \? AND status = 'ACTIVE' LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const found = state.members.find(
            (row) => row.user_id === Number(params[0]) &&
                row.organization_id !== Number(params[1]) &&
                row.status === "ACTIVE"
        );
        return [found ? [{ organization_id: found.organization_id }] : []];
    }

    if (/^SELECT id, status FROM organization_members WHERE organization_id = \? AND user_id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const member = state.members.find(
            (row) => row.organization_id === Number(params[0]) && row.user_id === Number(params[1])
        );
        return [member ? [{ id: member.id, status: member.status }] : []];
    }

    if (/^INSERT INTO organization_members \(organization_id, user_id, member_role, status\) VALUES \(\?, \?, \?, 'ACTIVE'\)$/i.test(clean)) {
        const [organization_id, user_id, member_role] = params;
        if (state.members.some((row) => row.organization_id === organization_id && row.user_id === user_id)) {
            throw sqlError("ER_DUP_ENTRY", "Duplicate organization membership");
        }
        state.members.push({
            id: state.nextMemberId++,
            organization_id,
            user_id,
            member_role,
            status: "ACTIVE",
            joined_at: new Date()
        });
        return [{ insertId: state.nextMemberId - 1 }];
    }

    if (/^UPDATE organization_members SET member_role = \?, status = 'ACTIVE' WHERE id = \?$/i.test(clean)) {
        const [member_role, id] = params;
        const member = state.members.find((row) => row.id === Number(id));
        if (member) Object.assign(member, { member_role, status: "ACTIVE" });
        return [{ affectedRows: member ? 1 : 0 }];
    }

    if (/^UPDATE users SET organization_id = \? WHERE id = \?$/i.test(clean)) {
        const [organization_id, id] = params;
        const user = state.users.find((row) => row.id === Number(id));
        if (user) user.organization_id = Number(organization_id);
        return [{ affectedRows: user ? 1 : 0 }];
    }

    if (/^SELECT COUNT\(\*\) AS administrator_count FROM organization_members WHERE organization_id = \? AND member_role = 'ORG_ADMIN' AND status = 'ACTIVE'$/i.test(clean)) {
        const count = state.members.filter(
            (row) => row.organization_id === Number(params[0]) &&
                row.member_role === "ORG_ADMIN" &&
                row.status === "ACTIVE"
        ).length;
        return [[{ administrator_count: count }]];
    }

    if (/^SELECT id, member_role, status FROM organization_members WHERE organization_id = \? AND user_id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const member = state.members.find(
            (row) => row.organization_id === Number(params[0]) && row.user_id === Number(params[1])
        );
        return [member ? [{ id: member.id, member_role: member.member_role, status: member.status }] : []];
    }

    if (/^UPDATE organization_members SET member_role = \? WHERE id = \?$/i.test(clean)) {
        const [member_role, id] = params;
        const member = state.members.find((row) => row.id === Number(id));
        if (member) member.member_role = member_role;
        return [{ affectedRows: member ? 1 : 0 }];
    }

    if (/^UPDATE organization_members SET status = 'INACTIVE' WHERE id = \?$/i.test(clean)) {
        const member = state.members.find((row) => row.id === Number(params[0]));
        if (member) member.status = "INACTIVE";
        return [{ affectedRows: member ? 1 : 0 }];
    }

    if (/^UPDATE users SET organization_id = NULL WHERE id = \? AND organization_id = \?$/i.test(clean)) {
        const [id, organizationId] = params;
        const user = state.users.find((row) => row.id === Number(id) && row.organization_id === Number(organizationId));
        if (user) user.organization_id = null;
        return [{ affectedRows: user ? 1 : 0 }];
    }

    if (/^SELECT last_entry_hash FROM audit_chain_state WHERE chain_id = 1 FOR UPDATE$/i.test(clean)) {
        return [[{ last_entry_hash: state.auditChainHead }]];
    }

    if (/^INSERT INTO audit_logs\b/i.test(clean)) {
        const [
            user_id, organization_id, user_email, organization_name, action,
            resource_type, resource_id, result, details_json, previous_log_hash, entry_hash
        ] = params;
        state.auditLogs.push({
            user_id,
            organization_id,
            user_email,
            organization_name,
            action,
            resource_type,
            resource_id,
            result,
            details_json,
            previous_log_hash,
            entry_hash
        });
        return [{ insertId: state.auditLogs.length }];
    }

    if (/^UPDATE audit_chain_state SET last_entry_hash = \? WHERE chain_id = 1$/i.test(clean)) {
        state.auditChainHead = params[0];
        return [{ affectedRows: 1 }];
    }

    throw new Error(`Unexpected offline organization SQL: ${clean}`);
}

pool.query = mockQuery;
pool.getConnection = async () => ({
    query: mockQuery,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {}
});

const app = express();
app.use(express.json());
app.use("/api/organizations", require("../src/routes/organizationRoutes"));

let server;
let baseUrl;
test.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

function tokenFor(userId, role = "PRODUCER") {
    return jwt.sign({ id: userId, role }, process.env.JWT_SECRET);
}

async function request(method, path, userId, body, claimedRole) {
    const headers = {};
    if (userId) headers.authorization = `Bearer ${tokenFor(userId, claimedRole)}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
}

test.beforeEach(resetState);

test("platform admins create organizations and successful changes are audited", async () => {
    const result = await request("POST", "/api/organizations", 1, {
        name: "  New Supply Co ",
        org_type: "PROCESSOR",
        country: "Sri Lanka",
        registration_number: "REG-01",
        slug: "client-controlled",
        status: "SUSPENDED",
        created_by: 5
    });
    assert.equal(result.status, 201);
    assert.equal(result.body.organization.name, "New Supply Co");
    assert.equal(result.body.organization.slug, "new-supply-co");
    assert.equal(result.body.organization.status, "ACTIVE");
    assert.equal(state.organizations.at(-1).created_by, 1);
    assert.equal(state.auditLogs.length, 1);
    assert.equal(state.auditLogs[0].action, "CREATE_ORGANIZATION");
    assert.equal(state.auditLogs[0].organization_id, result.body.organization.id);
});

test("organization details and member lists are restricted to the active organization", async () => {
    const details = await request("GET", "/api/organizations/10", 2);
    assert.equal(details.status, 200);
    assert.equal(details.body.organization.id, 10);

    const members = await request("GET", "/api/organizations/10/members", 2);
    assert.equal(members.status, 200);
    assert.equal(members.body.members.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(members.body.members[0], "password_hash"), false);

    const memberListDenied = await request("GET", "/api/organizations/10/members", 3);
    assert.equal(memberListDenied.status, 403);
    const crossOrganization = await request("GET", "/api/organizations/20", 2);
    assert.equal(crossOrganization.status, 403);
    const crossOrganizationMembers = await request("GET", "/api/organizations/20/members", 2);
    assert.equal(crossOrganizationMembers.status, 403);
});

test("member additions use the route organization, prevent duplicates, and audit success", async () => {
    const added = await request("POST", "/api/organizations/10/members", 2, {
        user_id: 5,
        member_role: "PROCESSOR",
        organization_id: 20
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.member.member_role, "PROCESSOR");
    assert.equal(state.members.find((row) => row.user_id === 5).organization_id, 10);
    assert.equal(state.users.find((row) => row.id === 5).organization_id, 10);
    assert.equal(state.auditLogs.at(-1).action, "ADD_ORGANIZATION_MEMBER");

    const duplicate = await request("POST", "/api/organizations/10/members", 2, {
        user_id: 5,
        member_role: "PROCESSOR"
    });
    assert.equal(duplicate.status, 409);
    assert.equal(state.auditLogs.length, 1);
});

test("membership changes deny unauthorized and cross-organization requests", async () => {
    const organizationCreation = await request("POST", "/api/organizations", 2, { name: "Unauthorized Org" });
    assert.equal(organizationCreation.status, 403);

    const ordinaryMember = await request("POST", "/api/organizations/10/members", 3, { user_id: 5 });
    assert.equal(ordinaryMember.status, 403);

    const crossOrganization = await request("POST", "/api/organizations/20/members", 2, { user_id: 5 });
    assert.equal(crossOrganization.status, 403);

    const userInOtherOrganization = await request("POST", "/api/organizations/10/members", 2, { user_id: 4 });
    assert.equal(userInOtherOrganization.status, 409);

    const platformRoleEscalation = await request("POST", "/api/organizations/10/members", 2, {
        user_id: 5,
        member_role: "ADMIN"
    });
    assert.equal(platformRoleEscalation.status, 400);
});

test("suspended organizations block their ordinary members from organization APIs", async () => {
    state.organizations.find((row) => row.id === 10).status = "SUSPENDED";

    const details = await request("GET", "/api/organizations/10", 2);
    assert.equal(details.status, 403);

    const addMember = await request("POST", "/api/organizations/10/members", 2, { user_id: 5 });
    assert.equal(addMember.status, 403);
});

test("only organization administrators can change roles and the last admin is protected", async () => {
    const staleClaim = await request("PATCH", "/api/organizations/10/members/3", 3, {
        member_role: "ORG_ADMIN"
    }, "ADMIN");
    assert.equal(staleClaim.status, 403);

    const lastAdminDemotion = await request("PATCH", "/api/organizations/10/members/2", 2, {
        member_role: "PRODUCER"
    });
    assert.equal(lastAdminDemotion.status, 409);
    assert.equal(state.members.find((row) => row.user_id === 2).member_role, "ORG_ADMIN");
    assert.equal(state.auditLogs.length, 0);
});

test("role updates, member removals, and audit records preserve the final administrator", async () => {
    const addAdmin = await request("POST", "/api/organizations/10/members", 2, {
        user_id: 5,
        member_role: "ORG_ADMIN"
    });
    assert.equal(addAdmin.status, 201);

    const demote = await request("PATCH", "/api/organizations/10/members/2", 2, {
        member_role: "PRODUCER"
    });
    assert.equal(demote.status, 200);
    assert.equal(state.auditLogs.at(-1).action, "UPDATE_ORGANIZATION_MEMBER_ROLE");

    const removeLastAdmin = await request("DELETE", "/api/organizations/10/members/5", 5);
    assert.equal(removeLastAdmin.status, 409);

    const removeMember = await request("DELETE", "/api/organizations/10/members/3", 5);
    assert.equal(removeMember.status, 200);
    assert.equal(state.members.find((row) => row.user_id === 3).status, "INACTIVE");
    assert.equal(state.users.find((row) => row.id === 3).organization_id, null);
    assert.equal(state.auditLogs.at(-1).action, "REMOVE_ORGANIZATION_MEMBER");
    assert.equal(state.auditLogs.length, 3);
});

test("missing and invalid authentication are rejected", async () => {
    const missing = await request("GET", "/api/organizations/10", null);
    assert.equal(missing.status, 401);

    const invalid = await fetch(`${baseUrl}/api/organizations/10`, {
        headers: { authorization: "Bearer not-a-valid-token" }
    });
    assert.equal(invalid.status, 401);
});
