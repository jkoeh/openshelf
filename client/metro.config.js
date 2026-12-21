const { getDefaultConfig } = require("expo/metro-config");
const { withNativeWind } = require("nativewind/metro");

const config = getDefaultConfig(__dirname);

// Mirror the Pages /api/v1/* Worker route for local web development. Only
// loopback clients and loopback Workers may participate in the dev proxy.
const enhance = config.server.enhanceMiddleware;
config.server.enhanceMiddleware = (middleware, server) => {
  const metro = enhance ? enhance(middleware, server) : middleware;
  return (req, res, next) => {
    if (!req.url.startsWith("/api/v1/")) return metro(req, res, next);
    const { host, origin } = req.headers;
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ||
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) ||
        (origin && origin !== `http://${host}`)) {
      res.writeHead(403).end();
      return;
    }
    const port = process.env.OPENSHELF_INTEGRATION === "1" ? 8788 : 8787;
    const upstream = `127.0.0.1:${port}`;
    const proxy = require("node:http").request({
      host: "127.0.0.1", port, method: req.method, path: req.url, agent: false,
      headers: { ...req.headers, host: upstream, connection: "close", ...(origin && { origin: `http://${upstream}` }) },
    }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    proxy.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on("close", () => proxy.destroy());
    req.pipe(proxy);
  };
};

module.exports = withNativeWind(config, { input: "./global.css" });
