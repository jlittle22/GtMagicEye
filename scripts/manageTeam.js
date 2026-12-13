import "dotenv/config";
import { connectDb, closeDb } from "../server/db.js";
import {
  createTeamWithLeader,
  setTeamMemberRole,
  removeTeamMember,
  listTeamsAdmin,
} from "../server/teams.js";

function usage() {
  console.error(`Usage: npm run manage-team -- <command> [args] [flags]

Commands:
  create --world <worldId> --alliance <allianceId> --name <teamName> --leader <username>
      Create a per-world single-alliance team and assign its initial leader.

  set-role --world <worldId> --alliance <allianceId> --user <username> --role <leader|member>
      Add a user to an existing team or change their role (leader or member).

  remove-member --world <worldId> --alliance <allianceId> --user <username>
      Remove a user's membership from a team (historical in-team cityState snapshots remain
      visible to leaders; future reports from the user are no longer shared).

  list [--world <worldId>]
      List teams and their members (optionally filtered to one world).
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

  const db = await connectDb();
  try {
    let result;

    switch (command) {
      case "create": {
        const worldId = getFlagValue(rest, "--world");
        const allianceRaw = getFlagValue(rest, "--alliance");
        const name = getFlagValue(rest, "--name");
        const leaderUsername = getFlagValue(rest, "--leader");
        const allianceId = Number(allianceRaw);
        result = await createTeamWithLeader(db, {
          worldId: worldId || "",
          allianceId,
          name: name || "",
          leaderUsername: leaderUsername || "",
        });
        break;
      }

      case "set-role": {
        const worldId = getFlagValue(rest, "--world");
        const allianceRaw = getFlagValue(rest, "--alliance");
        const username = getFlagValue(rest, "--user");
        const role = getFlagValue(rest, "--role");
        const allianceId = Number(allianceRaw);
        result = await setTeamMemberRole(db, {
          worldId: worldId || "",
          allianceId,
          username: username || "",
          role: role || "",
        });
        break;
      }

      case "remove-member": {
        const worldId = getFlagValue(rest, "--world");
        const allianceRaw = getFlagValue(rest, "--alliance");
        const username = getFlagValue(rest, "--user");
        const allianceId = Number(allianceRaw);
        result = await removeTeamMember(db, {
          worldId: worldId || "",
          allianceId,
          username: username || "",
        });
        break;
      }

      case "list": {
        const worldId = getFlagValue(rest, "--world");
        result = await listTeamsAdmin(db, worldId !== undefined ? { worldId } : {});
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
  console.error(`[manage-team] ${err.message}`);
  process.exit(1);
});
