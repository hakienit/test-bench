# Deploying Test Bench (runbook)

How to stand up and operate one hosted environment (dev, staging or production). The design and the
reasons behind it are in [docs/architecture.md](../docs/architecture.md): accounts and roles in
section 6, deployment in section 9.

| File | Purpose |
| ---- | ------- |
| `../Dockerfile` | The image: server, web app, git, git-lfs, chromium, tini |
| `entrypoint.sh` | Container start: environment to server arguments, passphrase file to stdin |
| `compose.yaml` | caddy and app for one VM |
| `Caddyfile` | TLS and the reverse proxy to the app on loopback |
| `deploy.sh` | Runs on the VM: pull, take the release files from the image, restart, wait for health |
| `env.example` | Template of `/opt/test-bench/.env` |

## 1. One-time setup per environment

Replace `<env>` with `dev`, `staging` or `production`.

1. **Azure** (architecture section 9.4):
   - resource group `rg-test-bench-<env>`;
   - Ubuntu 24.04 VM with a system-assigned managed identity and a Premium SSD data disk;
   - NSG: 443 and 80 from users (internal and, if they are invited, external) and CI runners, no public SSH;
   - DNS record for the hostname;
   - `AcrPull` on the registry and `get` on the Key Vault secrets for the VM identity;
   - a service principal for GitLab CI with `Virtual Machine Contributor` on the resource group.
2. **Key Vault**: create `vault-passphrase` (`openssl rand -base64 32`) and `admin-password` (12+
   characters, temporary). **Losing the vault passphrase makes every secret stored in Test Bench
   unrecoverable; never change it.**
3. **VM** (as root):

   ```sh
   # Docker Engine with the compose plugin, and the Azure CLI
   curl -fsSL https://get.docker.com | sh
   curl -sL https://aka.ms/InstallAzureCLIDeb | bash
   # Log rotation for containers
   printf '{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "5" } }\n' >/etc/docker/daemon.json
   systemctl restart docker

   # Data disk at /srv/test-bench/data (example for the first data disk)
   mkfs.ext4 /dev/disk/azure/scsi1/lun0
   mkdir -p /srv/test-bench/data
   echo '/dev/disk/azure/scsi1/lun0 /srv/test-bench/data ext4 defaults,nofail 0 2' >>/etc/fstab
   mount -a
   # The container runs as uid 1000 and needs an owner-only data directory
   chown 1000:1000 /srv/test-bench/data && chmod 700 /srv/test-bench/data

   mkdir -p /opt/test-bench/secrets /opt/test-bench/certs
   ```

4. **Settings and secrets** on the VM:

   ```sh
   cd /opt/test-bench
   cp <repo>/deploy/env.example .env && vi .env && chmod 600 .env    # TB_HOSTNAME, TB_ADMIN_USERNAME
   az login --identity
   for name in vault-passphrase admin-password; do
     az keyvault secret show --vault-name <kv> --name "$name" --query value -o tsv >"secrets/$(echo $name | tr - _)"
   done
   chown 1000:1000 secrets/* && chmod 400 secrets/*
   ```

   `secrets/admin_password` is read only on the first start, while the instance has no accounts. Keep the
   file in place (compose mounts it); its value no longer matters once the admin has changed the password.

5. **Bootstrap `deploy.sh`** (later deployments update it from the image):

   ```sh
   az acr login --name <acr>
   id=$(docker create <acr>.azurecr.io/test-bench:<sha>)
   docker cp "$id:/app/deploy/deploy.sh" /opt/test-bench/deploy.sh && docker rm "$id"
   chmod 700 /opt/test-bench/deploy.sh
   ```

6. **GitLab**: add the CI/CD variables from architecture section 9.6 (masked; protected for staging and
   production), protect `v*` tags, and require approval for the `production` environment.
7. **First deploy**: run the pipeline's deploy job (or `sudo /opt/test-bench/deploy.sh <image>` on the VM).
8. **First sign-in**: open `https://<hostname>`, sign in as `TB_ADMIN_USERNAME` with the temporary
   password, and set a new one. Then:
   - **Settings → Users**: create the accounts. Internal for staff, External (with an end date) for
     clients and partners. Give the Admin role to at least one more internal account, so the instance
     never depends on one person.
   - **Settings → Roles**: adjust Member or add custom roles if the defaults do not fit.
   - **Projects → New project**: name the project's lead; the lead adds the other members.
   - **Workbench**: switch AI off (hosted instances do not run agents yet).

## 2. Routine operations

| Task | How |
| ---- | --- |
| Deploy dev | Merge to the default branch; `deploy-dev` runs automatically |
| Deploy staging | Tag `vX.Y.Z-rc.N`, run `deploy-staging` in the tag pipeline |
| Deploy production | Tag `vX.Y.Z` on the accepted commit, run `deploy-staging` then `deploy-production` |
| Roll back code | Rerun the deploy job of an earlier pipeline, or `sudo /opt/test-bench/deploy.sh <acr>.azurecr.io/test-bench:<old-sha>` |
| Status | `cd /opt/test-bench && docker compose --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml ps` |
| Logs | Same prefix, `logs -f app` (or `caddy`) |
| Health from outside | `curl https://<hostname>/healthz` returns `{"status":"ok"}` |
| Restart | Same prefix, `restart app` |

## 3. Accounts (admins, in the UI)

| Task | How |
| ---- | --- |
| New colleague | Settings → Users → New user, Internal, temporary password; send it through a separate channel |
| Client or partner | New user, External, end date (for example the contract end); add them to projects as Viewer |
| Forgotten password or locked account | Settings → Users → Reset password: a new temporary password, all sessions end; a lock also ends after 15 minutes |
| Someone leaves | Disable the account (its sessions end at once; history stays) |
| Extend an external account | Edit its end date |
| Lost every admin password | On the VM, stop the stack and restore from backup, or ask a developer to reset an account in `bench.db`; there is no back door by design |

Leads manage the members of their project on the project's **Members** tab.

## 4. Running suites on a hosted instance

Suites run the project's own test tools from a local checkout. Prepare it once per repository:

```sh
cd /opt/test-bench
c() { docker compose --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml "$@"; }
c exec app sh -c 'mkdir -p /data/repos && git clone <https-url-with-read-token> /data/repos/<name>'
c exec -w /data/repos/<name> app sh -c 'corepack enable && pnpm install --frozen-lockfile'   # or npm ci
# Playwright suites: browsers on the data disk, so they survive a redeploy
c exec -w /data/repos/<name> -e PLAYWRIGHT_BROWSERS_PATH=/data/ms-playwright app npx playwright install chromium
```

Then add the repository in the project with the path `/data/repos/<name>`, and give Playwright suites
the plain variable `PLAYWRIGHT_BROWSERS_PATH=/data/ms-playwright`. Use a read-only deploy token in the
clone URL (git keeps it in `.git/config` on the data disk). Update the checkout with `git pull` and a
fresh install when the project changes. Runs reach only what the VM network reaches.

## 5. Restore

1. Stop the stack: the compose prefix above with `down`.
2. Pick the source:
   - the migration backup in `/srv/test-bench/data/test-bench/backups/` (taken before every schema
     upgrade);
   - or files restored from Azure Backup (File Recovery or a disk restore).
3. Replace `bench.db` with the chosen copy. Remove `bench.db-wal` and `bench.db-shm` if you restore a
   `.bak` file. Keep owner uid 1000 and mode 600.
4. Deploy the image that matches that database version (an older image refuses a newer database).
5. Check `/healthz` and sign in. Accounts come back with the data; secrets open only with the passphrase
   of the environment the data came from.

## 6. Troubleshooting

| Symptom | Cause and fix |
| ------- | ------------- |
| `deploy.sh` ends with `DEPLOY FAILED` | Read the app log lines it printed. `Cannot read the vault passphrase file`: owner or mode of `secrets/vault_passphrase`. `Data directory ...`: `/srv/test-bench/data` must be owned by uid 1000 with mode 700. `This hosted instance has no accounts yet`: `TB_ADMIN_USERNAME` or `secrets/admin_password` is missing. `The first admin's password is not valid (too-short)`: use 12+ characters |
| `The vault key does not match this data directory` | The passphrase file does not belong to this data. Put back the environment's own passphrase from Key Vault |
| Browser shows `{"error":"local-origin-required"}` or `same-origin-required` | `TB_HOSTNAME` differs from the hostname users open, or a proxy in between rewrites `Host` or `Origin` |
| Sign-in says the name or password is wrong for a valid account | The account may be disabled or past its end date (external), which look the same on purpose; check Settings → Users |
| `Account locked` | Five wrong passwords; wait 15 minutes or reset the password |
| A user sees `forbidden` or does not see a project | Their role in that project lacks the permission, or they are no member; external accounts only view |
| CI ingest gets `401` | The upload token is wrong or was deleted; ingest needs no account |
| PDF export fails | The image's `chromium` is missing or blocked; check `c exec app chromium --version` |
