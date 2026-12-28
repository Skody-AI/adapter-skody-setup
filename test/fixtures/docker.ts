import { writeFileSync } from "node:fs";

console.log("synthetic Docker stdout");
console.error("synthetic Docker stderr");
if (process.env.TEST_DOCKER_WAIT === "1") {
  process.on("SIGTERM", () => {
    console.error("Docker received SIGTERM");
    process.exit(143);
  });
  process.on("SIGINT", () => {
    console.error("Docker received SIGINT");
    process.exit(130);
  });
  writeFileSync(process.env.TEST_DOCKER_READY!, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  const code = Number(process.env.TEST_DOCKER_EXIT || 76);
  process.exitCode = code;
}
