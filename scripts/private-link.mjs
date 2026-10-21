// Links a private notes folder (outside every repository) into this checkout as private/, which git ignores.
import { lstat, stat, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const target = process.argv[2] ?? process.env.TEST_BENCH_PRIVATE_DIR;
if (!target) {
  process.stderr.write("Usage: pnpm private:link <folder>   (or set TEST_BENCH_PRIVATE_DIR)\n");
  process.exit(2);
}
const folder = resolve(target);
if (!(await stat(folder).then((s) => s.isDirectory(), () => false))) {
  process.stderr.write("Not a folder: " + folder + "\n");
  process.exit(1);
}
const link = join(fileURLToPath(new URL("..", import.meta.url)), "private");
if (await lstat(link).then(() => true, () => false)) {
  process.stdout.write("private/ already exists; remove it first to relink.\n");
  process.exit(0);
}
await symlink(folder, link, process.platform === "win32" ? "junction" : "dir");
process.stdout.write("Linked private/ -> " + folder + "\n");
