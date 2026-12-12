import "dotenv/config";
import { connectDb, closeDb } from "../server/db.js";
import {
  exportUserData,
  deleteUserData,
  exportPlayerData,
  suppressPlayer,
  unsuppressPlayer,
  purgeWorld,
  purgeInactiveUsers,
  wipeAllData,
} from "../server/privacyOps.js";
import { INACTIVE_ACCOUNT_DAYS } from "../shared/policy.js";

function usage() {
  console.error(`Usage: npm run privacy-ops -- <command> [args] [flags]

Commands (all destructive commands default to dry-run without --confirm):
  export-user <username>
      Export all stored data for a GT Magic Eye account as JSON (GDPR Arts. 15 & 20).

  delete-user <username> [--confirm]
      Delete a GT Magic Eye account and all reports/projections it submitted (GDPR Art. 17).

  export-player <worldId> --id <playerId> | --name <playerName>
      Export all stored data for any Grepolis player without needing an account (GDPR Art. 15).

  suppress-player <worldId> <playerId> [--confirm]
      Scrub a non-user player's supportDetails from reports/cityState and block future
      collection on that world (GDPR Arts. 17 & 21).

  unsuppress-player <worldId> <playerId>
      Remove a player from the suppression list if they withdraw their objection.

  purge-world <worldId> [--confirm]
      Delete all reports, cityState, players, and suppression records for a closed world.

  purge-inactive-users [--days=${INACTIVE_ACCOUNT_DAYS}] [--confirm]
      Delete accounts inactive for at least N days along with their submitted data.

  wipe-all-data [--confirm-wipe-all]
      Permanently delete ALL data across every collection (project shutdown or InnoGames request).
`);
}

function getFlagValue(args, flag) {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(prefix)) return args[i].slice(prefix.length);
  }
  return undefined;
}

async function main() {
  const [, , command, ...rest] = process.argv;
  if (!command || command === "--help" || command === "-h") {
    usage();
    process.exit(command ? 0 : 1);
  }

  const confirm = rest.includes("--confirm");
  const positional = rest.filter((arg, i) => {
    if (arg.startsWith("--")) return false;
    const prev = rest[i - 1];
    if (prev === "--id" || prev === "--name" || prev === "--days") return false;
    return true;
  });

  const db = await connectDb();
  try {
    let result;

    switch (command) {
      case "export-user": {
        const [username] = positional;
        if (!username) throw new Error("username is required");
        result = await exportUserData(db, username);
        if (!result) throw new Error(`user "${username}" not found`);
        break;
      }

      case "delete-user": {
        const [username] = positional;
        if (!username) throw new Error("username is required");
        result = await deleteUserData(db, username, { dryRun: !confirm });
        break;
      }

      case "export-player": {
        const [worldId] = positional;
        if (!worldId) throw new Error("worldId is required");
        const idRaw = getFlagValue(rest, "--id");
        const playerName = getFlagValue(rest, "--name");
        const playerId = idRaw !== undefined ? Number(idRaw) : undefined;
        result = await exportPlayerData(db, worldId, { playerId, playerName });
        break;
      }

      case "suppress-player": {
        const [worldId, idRaw] = positional;
        const playerId = Number(idRaw);
        if (!worldId || !Number.isInteger(playerId)) {
          throw new Error("worldId and integer playerId are required");
        }
        result = await suppressPlayer(db, worldId, playerId, { dryRun: !confirm });
        break;
      }

      case "unsuppress-player": {
        const [worldId, idRaw] = positional;
        const playerId = Number(idRaw);
        if (!worldId || !Number.isInteger(playerId)) {
          throw new Error("worldId and integer playerId are required");
        }
        result = await unsuppressPlayer(db, worldId, playerId);
        break;
      }

      case "purge-world": {
        const [worldId] = positional;
        if (!worldId) throw new Error("worldId is required");
        result = await purgeWorld(db, worldId, { dryRun: !confirm });
        break;
      }

      case "purge-inactive-users": {
        const daysRaw = getFlagValue(rest, "--days");
        const inactiveDays = daysRaw !== undefined ? Number(daysRaw) : INACTIVE_ACCOUNT_DAYS;
        if (!Number.isFinite(inactiveDays) || inactiveDays <= 0) {
          throw new Error("--days must be a positive number");
        }
        result = await purgeInactiveUsers(db, { inactiveDays, dryRun: !confirm });
        break;
      }

      case "wipe-all-data": {
        const confirmWipe = rest.includes("--confirm-wipe-all");
        result = await wipeAllData(db, { dryRun: !confirmWipe });
        break;
      }

      default:
        usage();
        throw new Error(`unknown command "${command}"`);
    }

    console.log(JSON.stringify(result, null, 2));
  } finally {
    await closeDb();
  }
}

main().catch((err) => {
  console.error(`[privacy-ops] ${err.message}`);
  process.exit(1);
});
