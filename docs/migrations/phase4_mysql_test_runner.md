# Phase 4 Local MySQL Test Runner

## Safety behavior

`backend/scripts/phase4-migration-test.js` is separate from the application
migration CLI and does not load dotenv files. It reads only these process
environment variables:

- `PHASE4_TEST_DB_HOST`
- `PHASE4_TEST_DB_PORT`
- `PHASE4_TEST_DB_USER`
- `PHASE4_TEST_DB_PASSWORD`
- `PHASE4_TEST_DB_NAME`

The host, port, and database name are restricted to `127.0.0.1`, `3306`, and
`trusttrace_phase4_migration_test`. With no confirmation flag, the runner only
validates configuration and does not connect to a database.

DDL requires the explicit `--confirm-phase4-test-ddl` flag. Before creating
anything, the runner verifies the MySQL server identity, confirms that the
connection has no selected schema, and queries the server to ensure the fixed
target database does not already exist. It refuses to use an existing target.
After creating the new database, it opens a new connection to that exact
database, re-verifies server identity and selected database, and checks that
the schema contains no tables before applying DDL.

TLS certificate-chain verification and endpoint identity verification are
required; there is no unverified TLS fallback. The MySQL server certificate
must chain to a CA trusted by Node.js and contain an IP subject alternative
name for `127.0.0.1`. If the local CA is not already trusted, set
`NODE_EXTRA_CA_CERTS` to its PEM file path in PowerShell before starting Node.
The runner does not read or print that file's contents.

Only the four core `CREATE TABLE` statements are extracted from
`docs/database_schema.sql`; database-selection directives and any unapproved
statements are never executed. The runner then invokes the Phase 3 migrator
with the verified connection. It never drops or cleans up a database. If any
step fails after database creation, that database is left in place and future
runs will refuse to reuse it; inspect and authorize any separate cleanup
procedure manually.

No runner, SQL, migration, or database test is executed by configuring these
variables. Configuration alone does not make a database connection.

## Configure a local PowerShell session

Run these commands from the repository root in the PowerShell session that will
later invoke the runner.
Use a dedicated local test account and do not paste its password into chat or
save it in a script or shell history:

```powershell
$env:PHASE4_TEST_DB_HOST = '127.0.0.1'
$env:PHASE4_TEST_DB_PORT = '3306'
$env:PHASE4_TEST_DB_NAME = 'trusttrace_phase4_migration_test'
$env:PHASE4_TEST_DB_USER = Read-Host 'Dedicated local test MySQL username'
$env:NODE_EXTRA_CA_CERTS = 'C:\path\to\local-mysql-ca.pem'
$securePassword = Read-Host 'Dedicated local test MySQL password' -AsSecureString
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
try {
    $env:PHASE4_TEST_DB_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
}
```

The password is necessarily available in the process environment while the
runner uses it. Do not display or export the environment. The default dry run
can be invoked with:

```powershell
node backend/scripts/phase4-migration-test.js
```

The DDL-enabled command is intentionally separate and must not be run until
the database server, dedicated account, migration prerequisites, and target
absence have been independently confirmed:

```powershell
node backend/scripts/phase4-migration-test.js --confirm-phase4-test-ddl
```

After the test process is finished, clear the session variables:

```powershell
$env:PHASE4_TEST_DB_PASSWORD = $null
$env:PHASE4_TEST_DB_USER = $null
$env:PHASE4_TEST_DB_HOST = $null
$env:PHASE4_TEST_DB_PORT = $null
$env:PHASE4_TEST_DB_NAME = $null
$env:NODE_EXTRA_CA_CERTS = $null
Remove-Variable securePassword, passwordPointer -ErrorAction SilentlyContinue
```
