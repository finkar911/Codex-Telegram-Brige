import { AppServer } from "../lib/rpc.js";
const rpc = new AppServer();
try {
  const { data: [entry] } = await rpc.call("hooks/list", { cwds: [process.cwd()] });
  const hook = entry.hooks.find(h => h.command?.includes("telegram-bridge/permission.mjs"));
  console.log("PermissionRequest:", hook?.trustStatus, "enabled:", hook?.enabled,
    "timeout:", hook?.timeoutSec, "errors:", entry.errors.length);
  const { data } = await rpc.call("mcpServerStatus/list", { serverName: "telegram_bridge" });
  const found = data.some(s => s.tools?.ask_telegram);
  console.log("MCP ask_telegram:", found ? "OK" : "MISSING");
  if (!found || !hook || entry.errors.length) process.exitCode = 1;
} finally {
  rpc.close();
}

if (process.argv.includes("--live")) {
  const { credentials } = await import("../desktop/ipc.mjs");
  const { loadConfig, loadState } = await import("../lib/config.js");
  const { TelegramClient } = await import("../lib/telegram.js");
  const net = await import("node:net");
  const channel = credentials();
  const config = loadConfig();
  const state = loadState(config.stateFile);
  for (const type of ["questions", "permissions"]) {
    console.log(type, state.notifications?.[type] === false ? "OFF" : "ON");
  }
  await new Promise(resolve => {
    const socket = net.connect(channel.address, () => {
      console.log("Desktop IPC: connected");
      socket.destroy();
    });
    socket.on("error", () => {
      console.log("Desktop IPC: offline");
      process.exitCode = 1;
    });
    socket.once("close", resolve);
  });
  const tg = new TelegramClient({ token: config.token, apiBase: config.apiBase });
  try {
    const chat = await tg.call("getChat", { chat_id: config.ownerId });
    console.log("Telegram chat:", chat.type);
    if (chat.type !== "private") process.exitCode = 1;
  } catch (error) {
    console.log("Telegram:", error.message);
    process.exitCode = 1;
  }
}
