import { defineConfig } from "vitest/config";

// The tests never look at the git checkouts of the computer they run on.
// A test that needs them sets TELLAGEN_CODE_CHECKOUTS itself. The plugin
// version of the shell that runs the tests is not sent either; a test that
// needs one sets TELLAGEN_PLUGIN_VERSION itself.
export default defineConfig({
  test: { env: { TELLAGEN_CODE_CHECKOUTS: "off", TELLAGEN_PLUGIN_VERSION: "" } },
});
