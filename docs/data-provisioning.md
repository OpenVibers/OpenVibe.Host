# Provisioning a service database

`sudo ovhost data provision <service> [--dry-run]` runs `roles/data/add-service.sh` from the installed ovhost tree. The command requires a service listed in the host inventory and root privileges for a real run. Dry run prints the command without changing the host.

Before anything is written, ovhost checks where the output goes and which database it is for, and stops with "nothing was done" (exit 1) when either is unclear:

- **Options.** `--dry-run` is the only option. Anything else (`--env-file <path>`, `--env production`, `--database <name>`, a typo such as `--dryrun`, `--dry-run=false`, a second service) is refused. The command used to ignore them and do a real run.
- **Where the output goes.** The env file is the service's own `services.<id>.envFile` from the inventory, passed to the script as `--env-file`. A service with no `envFile`, or an env file another service also reads, is refused.
- **Which database.** `add-service.sh` creates `ov_<id>` (`-` becomes `_`), owned by role `ov_<id>`. The inventory's `services.<id>.databases` must name exactly that database. A service that declares no database, or runs against another one (a different name, a second database, another owner role), is refused: provisioning it would point `DATABASE_URL` at a new, empty database that no backup or drill covers.

`ovhost service add <id>` runs the same checks before its first write (the inventory, the clone, the env file): it takes only `--dry-run`, and an example entry on another database or owner is refused, dry run too. Whether the service needs a database is known only from its cloned `.env.example`, so a service that declares none but whose `.env.example` has `DATABASE_URL` stops after the clone, before its env file is written.

`add-service.sh` itself also stops (exit 2, before the root check and before any write) on an argument it does not take: anything other than `<service>` or `<service> --env-file <absolute path>`.

The role creates the PostgreSQL database and roles, a Valkey user, and sets `DATABASE_URL`, `DATABASE_DIRECT_URL`, `VALKEY_URL` and `VALKEY_PREFIX` in the service env file. Before it writes them, the env file is set to root:root, mode 0600, whether the role created it or it was already there (it says so when it changed an owner or mode). It is idempotent and prints setting names rather than values. ovhost redacts connection URLs and password assignments from command output.
