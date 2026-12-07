/** The `loopin` executable: the npm `bin` (dist/cli.js) and the standalone binary Loopin.app ships. */
import { runCli } from "./cli";

void runCli(process.argv.slice(2)).then((code) => {
  if (code !== 0) process.exit(code);
});
