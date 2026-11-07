// Global setup of the project's own config: proves the wrapper kept the relative path working.
export default async function setup(): Promise<void> {
  process.env.TB052_SETUP_RAN = "yes";
}
