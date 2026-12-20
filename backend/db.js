// =====================================================
// JUSTBRAND DATABASE CONNECTION
// =====================================================
// Single shared SQLite connection (WAL mode) used by both
// server.js and business.js. Creating the connection here
// means every module sees the same tables and transactions.

import Database from "better-sqlite3";

const dbPath = process.env.JB_TEST_LOCAL === "1"
  ? "./justbrand-test.db"
  : (process.env.JB_DATABASE_PATH || "/home/u465228778/justbrand-data/justbrand.db");
const db = new Database(dbPath, { fileMustExist: process.env.JB_TEST_LOCAL !== "1" });

db.pragma("journal_mode = WAL");

console.log("JustBrand database connected.");

export default db;
