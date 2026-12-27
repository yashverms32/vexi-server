// Runs each check once and prints it: npm run check
import { capitalize, loadConfig } from "./config.js";
import { getHomeServerStatus, homeServerConfigFromEnv } from "./home-server.js";
import { getServicesStatus } from "./service-status.js";

const config = loadConfig();
if (config.services) {
  const status = await getServicesStatus(config.services.list, {}, config.services.name);
  console.log(`${config.services.name}: ${status.summary}`);
  console.table(status.services);
} else {
  console.log("Services: not configured.");
}

const name = config.homeServer?.name ?? "the home server";
const homeServer = homeServerConfigFromEnv(process.env, name);
if (homeServer) {
  const status = await getHomeServerStatus(homeServer);
  console.log(`${capitalize(name)}: ${status.summary}`);
  if (status.host) console.table([status.host]);
  console.table(status.guests);
  console.table(status.storage);
} else {
  console.log(`${capitalize(name)}: not set up. Add PROXMOX_URL and PROXMOX_TOKEN to .env.`);
}
