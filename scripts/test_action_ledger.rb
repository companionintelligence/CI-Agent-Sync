#!/usr/bin/env ruby

require "fileutils"
require "json"
require "open3"
require "rbconfig"
require "time"
require "tmpdir"

root = File.expand_path("..", __dir__)
script = File.join(root, "scripts", "action-ledger.rb")

# A fixed start time for the test clock: 2026-01-01T00:00:00Z.
T0 = 1_767_225_600

def check(condition, message)
  raise message unless condition
end

# Whether a process has a file of this name open: from /proc on Linux, from
# lsof elsewhere.
def holds_open?(pid, name)
  if File.directory?("/proc/self/fd")
    fd_dir = "/proc/#{pid}/fd"
    targets = begin
      Dir.children(fd_dir).map { |fd| File.readlink(File.join(fd_dir, fd)) rescue "" }
    rescue SystemCallError
      []
    end
    return targets.any? { |target| target.end_with?("/#{name}") }
  end
  begin
    output, = Open3.capture3("lsof", "-a", "-p", pid.to_s, "-Fn")
  rescue Errno::ENOENT
    raise "the lock test needs lsof, or /proc on Linux"
  end
  output.each_line.any? { |line| line.start_with?("n") && line.chomp.end_with?("/#{name}") }
end

# Polls until the block is true; false after the timeout.
def wait_for(seconds)
  deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + seconds
  until yield
    return false if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
    sleep 0.05
  end
  true
end

Dir.mktmpdir("agent-configs-ledger-test") do |workdir|
  ledger_root = File.join(workdir, "ledger")
  outside = File.join(workdir, "outside")
  FileUtils.mkdir_p(outside)
  base_env = {
    "AGENT_CONFIGS_LEDGER_ROOT" => ledger_root,
    "AGENT_CONFIGS_LEDGER_TTL_CEILING" => nil,
    "AGENT_CONFIGS_LEDGER_TEST_NOW" => nil,
    "USER" => "test-user",
  }
  # Runs one ledger command; returns [exit status, parsed JSON or nil, stderr].
  ledger = lambda do |*args, env: {}|
    output, error, status = Open3.capture3(base_env.merge(env), RbConfig.ruby, script, *args)
    parsed = begin
      JSON.parse(output)
    rescue JSON::ParserError
      nil
    end
    [status.exitstatus, parsed, error]
  end
  run = lambda do |*args, env: {}|
    code, parsed, error = ledger.call(*args, env: env)
    abort "ledger command failed: #{args.join(" ")}\n#{error}" unless code.zero?
    parsed
  end
  at = ->(offset) { { "AGENT_CONFIGS_LEDGER_TEST_NOW" => (T0 + offset).to_s } }
  iso = ->(offset) { Time.at(T0 + offset).utc.iso8601 }
  plan = lambda do |ttl: 60, env: at.call(0)|
    run.call("plan", "--json", "--action", "marketplace_full_qa", "--target", "core-1", "--reason", "release test", "--ttl", ttl.to_s, env: env)
  end
  status_of = ->(id) { JSON.parse(File.read(File.join(ledger_root, "#{id}.json"))).fetch("status") }

  # Plan, approve with confirmation, complete, list.
  pending = run.call("plan", "--json", "--action", "marketplace_full_qa", "--target", "core-1", "--reason", "release test")
  check(pending["status"] == "pending", "plan was not pending")
  id = pending.fetch("id")
  code, = ledger.call("approve", "--id", id)
  check(code == 2, "approval without confirmation was accepted")
  approved = run.call("approve", "--json", "--id", id, "--confirm")
  check(approved["status"] == "approved", "approval did not record")
  completed = run.call("complete", "--json", "--id", id, "--result", "passed")
  check(completed["status"] == "completed" && completed["result"] == "passed", "completion did not record")
  listed = run.call("list", "--json")
  check(listed.any? { |record| record["id"] == id && record["status"] == "completed" }, "list did not return completed record")

  # The test clock fixes every time the ledger writes.
  record = plan.call(ttl: 60, env: at.call(0))
  check(record["requested_at"] == iso.call(0) && record["expires_at"] == iso.call(60), "test clock did not set the window")
  approved = run.call("approve", "--json", "--id", record["id"], "--confirm", env: at.call(10))
  check(approved["approved_at"] == iso.call(10), "test clock did not set approved_at")
  completed = run.call("complete", "--json", "--id", record["id"], env: at.call(59))
  check(completed["status"] == "completed" && completed["completed_at"] == iso.call(59), "complete in the last second of the window failed")

  # complete after the window closes fails and saves the record as expired.
  record = plan.call(ttl: 60)
  run.call("approve", "--json", "--id", record["id"], "--confirm", env: at.call(10))
  code, _, error = ledger.call("complete", "--json", "--id", record["id"], env: at.call(60))
  check(code == 2 && error.include?("expired"), "complete after the window did not fail")
  check(status_of.call(record["id"]) == "expired", "complete after the window left the record #{status_of.call(record["id"])}")
  %w[approve complete cancel].each do |name|
    code, = ledger.call(name, "--json", "--id", record["id"], "--confirm", env: at.call(61))
    check(code == 2 && status_of.call(record["id"]) == "expired", "#{name} changed an expired record")
  end

  # approve after the window closes fails and saves the record as expired.
  record = plan.call(ttl: 60)
  code, = ledger.call("approve", "--json", "--id", record["id"], "--confirm", env: at.call(60))
  check(code == 2 && status_of.call(record["id"]) == "expired", "approve after the window did not expire the record")

  # Only ids that plan creates are accepted, and records resolve inside the root.
  decoy = File.join(outside, "decoy.json")
  decoy_body = JSON.pretty_generate(pending.merge("id" => "decoy", "status" => "pending", "expires_at" => iso.call(3600))) + "\n"
  File.write(decoy, decoy_body)
  ["../outside/decoy", "#{outside}/decoy", "ledger-x", "ledger-20260101T000000Z-0000000g", "", " #{id}"].each do |bad|
    %w[approve complete cancel].each do |name|
      code, _, error = ledger.call(name, "--json", "--id", bad, "--confirm", env: at.call(1))
      check(code == 2, "#{name} accepted the id #{bad.inspect}")
      check(error.include?("--id"), "#{name} refused #{bad.inspect} for another reason: #{error}")
    end
  end
  check(File.read(decoy) == decoy_body, "a refused id changed a file outside the ledger root")
  code, _, error = ledger.call("cancel", "--json", "--id", "ledger-20260101T000000Z-00000000")
  check(code == 2 && error.include?("not found"), "an unknown ledger id was not refused as missing")

  linked = "ledger-20260101T000000Z-0000abcd"
  File.symlink(decoy, File.join(ledger_root, "#{linked}.json"))
  %w[approve complete cancel].each do |name|
    code, _, error = ledger.call(name, "--json", "--id", linked, "--confirm", env: at.call(1))
    check(code == 2 && error.include?("outside the ledger root"), "#{name} followed a record link out of the ledger root")
  end
  check(File.read(decoy) == decoy_body, "a record link changed a file outside the ledger root")
  check(run.call("list", "--json").none? { |listed_record| listed_record["id"] == "decoy" }, "list read a record outside the ledger root")
  File.delete(File.join(ledger_root, "#{linked}.json"))

  # A record is used only from the file of its own id: a file whose id field
  # names another record is refused, and neither file changes.
  record = plan.call(ttl: 600)
  copy_id = "ledger-20260101T000000Z-0000beef"
  copy_path = File.join(ledger_root, "#{copy_id}.json")
  FileUtils.cp(File.join(ledger_root, "#{record["id"]}.json"), copy_path)
  %w[approve complete cancel].each do |name|
    code, _, error = ledger.call(name, "--json", "--id", copy_id, "--confirm", env: at.call(1))
    check(code == 2 && error.include?("holds another id"), "#{name} used a record file that holds another id")
  end
  check(status_of.call(record["id"]) == "pending", "a command on a copied record file changed the original record")
  check(JSON.parse(File.read(copy_path))["status"] == "pending", "a refused command changed the copied record file")
  check(run.call("list", "--json").count { |listed_record| listed_record["id"] == record["id"] } == 1, "list showed a record file that holds another id")
  File.delete(copy_path)

  # Time to live: positive, at most one day by default, or the configured ceiling.
  code, = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", "--ttl", "0")
  check(code == 2, "a zero time to live was accepted")
  code, _, error = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", "--ttl", "86401")
  check(code == 2 && error.include?("86400"), "a time to live above the default ceiling was accepted")
  check(plan.call(ttl: 86_400)["expires_at"] == iso.call(86_400), "the default ceiling refused one day")
  ceiling = { "AGENT_CONFIGS_LEDGER_TTL_CEILING" => "120" }
  code, = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", "--ttl", "121", env: ceiling)
  check(code == 2, "a time to live above the configured ceiling was accepted")
  code, = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", env: ceiling)
  check(code == 2, "the default time to live was accepted above the configured ceiling")
  check(plan.call(ttl: 120, env: ceiling.merge(at.call(0)))["expires_at"] == iso.call(120), "the configured ceiling refused its own value")
  ["0", "-5", "abc", "1.5"].each do |bad|
    code, = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", "--ttl", "60", env: { "AGENT_CONFIGS_LEDGER_TTL_CEILING" => bad })
    check(code == 2, "the ceiling #{bad.inspect} was accepted")
  end

  # An option the parser cannot read is a refusal like any other: exit 2, one line on stderr
  # and no record.
  records = Dir[File.join(ledger_root, "ledger-*.json")].length
  [["--ttl", "soon"], ["--ttl"], ["--no-such-option"]].each do |extra|
    code, _, error = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", *extra)
    check(code == 2 && error.lines.length == 1, "plan #{extra.join(" ")} was not refused cleanly: #{code} #{error}")
  end
  check(Dir[File.join(ledger_root, "ledger-*.json")].length == records, "a refused plan wrote a record")

  # The test clock is refused when malformed, when it is later than the real
  # clock, and without a ledger root of its own. list is used because it
  # writes nothing, even if a clock were wrongly accepted.
  ["soon", "-1", "1.5"].each do |bad|
    code, = ledger.call("list", "--json", env: { "AGENT_CONFIGS_LEDGER_TEST_NOW" => bad })
    check(code == 2, "the test clock #{bad.inspect} was accepted")
  end
  code, _, error = ledger.call("list", "--json", env: { "AGENT_CONFIGS_LEDGER_TEST_NOW" => (Time.now.to_i + 3600).to_s })
  check(code == 2 && error.include?("real clock"), "a test clock later than the real clock was accepted")
  code, _, error = ledger.call("list", "--json", env: { "AGENT_CONFIGS_LEDGER_ROOT" => nil, "AGENT_CONFIGS_LEDGER_TEST_NOW" => T0.to_s })
  check(code == 2 && error.include?("AGENT_CONFIGS_LEDGER_ROOT"), "the test clock applied without a ledger root")
  default_root = File.join(root, "local", "action-ledger")
  code, _, error = ledger.call("list", "--json", env: { "AGENT_CONFIGS_LEDGER_ROOT" => default_root, "AGENT_CONFIGS_LEDGER_TEST_NOW" => T0.to_s })
  check(code == 2 && error.include?("default ledger"), "the test clock applied to the default ledger")

  # Writes are serialized: a command waits for the ledger lock and loads the
  # record only once it holds it, so it sees the write made before it. The
  # test holds the lock, waits until approve has the lock file open (it then
  # blocks in flock), changes the record and releases the lock. A ledger that
  # never opens the lock file fails the wait. The test still depends on
  # timing: approve gets ten seconds to reach the lock.
  record = plan.call(ttl: 600)
  lock_path = File.join(ledger_root, ".ledger.lock")
  File.open(lock_path, File::RDWR | File::CREAT, 0o600) do |lock|
    lock.flock(File::LOCK_EX)
    stdin, stdout, stderr, waiter = Open3.popen3(base_env.merge(at.call(1)), RbConfig.ruby, script, "approve", "--json", "--id", record["id"], "--confirm")
    stdin.close
    check(wait_for(10) { holds_open?(waiter.pid, ".ledger.lock") || !waiter.alive? }, "approve did not reach the ledger lock in ten seconds")
    check(waiter.alive?, "approve did not wait for the ledger lock")
    check(status_of.call(record["id"]) == "pending", "approve wrote while another command held the lock")
    path = File.join(ledger_root, "#{record["id"]}.json")
    File.write(path, JSON.pretty_generate(JSON.parse(File.read(path)).merge("status" => "cancelled")) + "\n")
    lock.flock(File::LOCK_UN)
    check(waiter.join(10), "approve did not finish after the lock was released")
    check(waiter.value.exitstatus == 2, "approve did not see the write made while it waited")
    check(status_of.call(record["id"]) == "cancelled", "approve replaced a write made while it waited")
    stdout.close
    stderr.close
  end

  # Concurrent cancels of one record: exactly one succeeds. This catches a
  # missing lock only when the processes happen to overlap.
  record = plan.call(ttl: 600)
  waiters = Array.new(6) do
    Open3.popen3(base_env.merge(at.call(1)), RbConfig.ruby, script, "cancel", "--json", "--id", record["id"]).tap { |stdin, *| stdin.close }
  end
  codes = waiters.map do |_stdin, stdout, stderr, waiter|
    stdout.read
    stderr.read
    waiter.value.exitstatus
  end
  check(codes.count(0) == 1 && codes.count(2) == 5, "concurrent cancels returned #{codes.inspect}")
  check(status_of.call(record["id"]) == "cancelled", "concurrent cancels left #{status_of.call(record["id"])}")

  # The lock file is never followed through a link.
  File.delete(lock_path)
  File.symlink(File.join(outside, "lock-target"), lock_path)
  code, _, error = ledger.call("plan", "--json", "--action", "a", "--target", "t", "--reason", "r", "--ttl", "60")
  check(code == 2 && error.include?("lock"), "the ledger followed a linked lock file")
  check(!File.exist?(File.join(outside, "lock-target")), "the ledger created a file through a linked lock")
end

puts "action ledger tests: ok"
