import { addCuaConfig } from "./cua-driver.mjs";
import tauri from "@tauri-apps/cli";
import { localIdentity, needsLocalSigning } from "./macos-signing.mjs";

const args = process.argv.slice(2);
try {
  // Sign inside Tauri so the app inside the DMG has the same identity as the loose bundle.
  if (needsLocalSigning(args, process.platform, process.env)) {
    process.env.APPLE_SIGNING_IDENTITY = localIdentity(process.env.OLLIE_SIGNING_IDENTITY);
  }
  addCuaConfig(args);
  await tauri.run(args, "pnpm tauri");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
