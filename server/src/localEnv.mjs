import { loadEnvFile } from "node:process";

// Load before importing modules that read settings from the environment.
try { loadEnvFile(); } catch (error) {
  if (error.code !== "ENOENT") throw error;
}
