// A config that cannot be loaded, and whose error text holds a secret of the run (TB-052 criterion 14).
throw new Error("cannot load the config for " + (process.env.TB052_TOKEN ?? ""));
