// Golden responses recorded from the pre-#939 CLI (b227988ac) with a fresh fake macOS home.
// install.sh recognizes the old CLI's dsh-tui install capability before asking it to uninstall.
switch (process.argv.slice(2).join(" ")) {
  case "revive service status --json":
    process.stdout.write(JSON.stringify({
      path: `${process.env.HOME}/.config/systemd/user/automagik-herdr-revive.service`,
      installed: false,
      ours: false,
      enabled: false,
    }, null, 2) + "\n");
    break;
  case "dsh-tui uninstall":
    process.stdout.write("dsh-TUI is not installed; nothing to remove.\n");
    break;
  case "revive service uninstall":
    process.stderr.write("am: The revive login service is built for Linux (a systemd user unit) so far; macOS (launchd) is the next delivery of #939. Until then, run am revive by hand after a restart of this computer.\n");
    process.exitCode = 1;
    break;
  default:
    throw new Error(`No recorded pre-#939 CLI response for ${process.argv.slice(2).join(" ")}`);
}
