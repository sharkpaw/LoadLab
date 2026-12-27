process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';
process.env.BETTER_AUTH_SECRET ??= 'unit-test-secret-0123456789abcdef0123456789';
// its plugin looks for a database as soon as it loads
process.env.MCP_OAUTH ??= 'false';
process.env.NODE_ENV = 'test';
