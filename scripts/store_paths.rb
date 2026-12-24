# frozen_string_literal: true

require "fileutils"
require "pathname"

# Where the Ruby store scripts may write. A packaged build ships without src/, or sits in
# Homebrew's Cellar (packagedBuild in src/operations.ts). It, and the desktop app, may be signed
# or read-only and are replaced by updates, so they write to the state folder, never under ROOT.
module StorePaths
  ROOT = File.expand_path("..", __dir__)
  PACKAGED = !File.exist?(File.join(ROOT, ".git")) &&
    (!File.exist?(File.join(ROOT, "src", "cli.ts")) || File.realpath(ROOT).split("/").include?("Cellar"))
  INSTALLED = ENV["CI_AGENT_SYNC_DESKTOP"] == "1" || PACKAGED

  module_function

  # The folder src/run-log.ts calls stateDir.
  def state_dir
    own = ENV["CI_AGENT_SYNC_STATE"].to_s
    return File.expand_path(own) unless own.empty?

    xdg = ENV["XDG_STATE_HOME"].to_s
    return File.join(xdg, "ci-agent-sync") if Pathname.new(xdg).absolute?

    File.join(Dir.home, ".local", "state", "ci-agent-sync")
  end

  # local/ in a checkout, else the state folder.
  def local(*parts)
    File.join(INSTALLED ? state_dir : File.join(ROOT, "local"), *parts)
  end

  # Call before an installed build writes under the state folder: it is private, as the run log
  # makes it.
  def prepare_state_dir
    FileUtils.mkdir_p(state_dir, mode: 0o700) if INSTALLED
  end

  # A file the user writes, at `checkout` in a checkout. An installed build reads `name` in the
  # state folder, which an update keeps. The desktop app over a checkout still reads the
  # checkout's file when the state folder has none.
  def own_file(checkout, name)
    own = File.join(ROOT, checkout)
    return own unless INSTALLED

    kept = File.join(state_dir, name)
    PACKAGED || File.exist?(kept) || !File.exist?(own) ? kept : own
  end

  # The targets agentctl sync reads without --targets.
  def targets_file
    own_file(File.join("sync", "targets.yaml"), "sync-targets.yaml")
  end

  # The machine profile, as machineProfile in src/operations.ts has it.
  def machine_profile
    own_file(File.join("profiles", "machines", "local.yaml"), "machine-profile.yaml")
  end

  # The whole install holding ROOT, as installFolder in src/operations.ts has it: the app around
  # it, the folder of the macOS bundle, or else ROOT itself.
  def install_folder
    real = File.realpath(ROOT)
    folder = real
    until File.dirname(folder) == folder
      return folder if folder.downcase.end_with?(".app") && real.start_with?(File.join(folder, "Contents", ""))

      folder = File.dirname(folder)
    end
    bundle = File.dirname(File.dirname(real))
    real == File.join(bundle, "lib", "agent-sync") && File.exist?(File.join(bundle, "runtime")) ? bundle : real
  end

  # Whether `path` is `folder` or inside it, compared by device and inode as render does.
  def within?(path, folder)
    at = File.expand_path(path)
    at = File.dirname(at) until File.exist?(at) || File.dirname(at) == at
    at = File.realpath(at)
    loop do
      return true if File.identical?(at, folder)

      parent = File.dirname(at)
      return false if parent == at

      at = parent
    end
  end
end
