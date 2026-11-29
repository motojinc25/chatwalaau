"""WeDX MCP Bridge hub (PRP-0269, UDR-0250).

ChatWalaau implements the hub side of the open protocol ``wedx.mcp-bridge/1``
(the bridge project's ``spec/protocol.md``): discovery, RFC 8628-shaped pairing,
the bridge socket, and MCP sessions over channels. A ``bridge`` entry of
``mcp_servers.jsonc`` becomes a :class:`~app.mcp.bridge.tool.BridgeMCPTool`.

Modules:
- ``protocol``: constants and frame helpers (no I/O);
- ``store``: the device store (CTR-0292, digests only);
- ``pairing``: pending device codes in memory (CTR-0291);
- ``hub``: connected devices, channels, presence (CTR-0290);
- ``tool``: the MCP tool whose transport is a channel (CTR-0060);
- ``router``: discovery, pairing, administration and the socket (CTR-0290, CTR-0291).
"""
