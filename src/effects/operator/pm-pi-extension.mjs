// Native Pi registers this PM attempt's HTTP MCP server in its own session.
// The token is child-local environment only, not a CLI argument or settings file.
export default function (pi) {
  const name = process.env.RH_PM_MCP_NAME;
  const url = process.env.RH_PM_MCP_URL;
  const authorization = process.env.RH_PM_MCP_AUTH;
  if (!name || !url || !authorization) throw new Error('PM tool binding missing');
  pi.registerMcpServer(name, { url, headers: { Authorization: authorization }, exposure: 'direct' });
}
