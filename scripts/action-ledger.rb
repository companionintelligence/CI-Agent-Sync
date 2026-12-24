#!/usr/bin/env ruby

# Small local approval ledger. It records intent and approval; it never
# performs the requested mutation. Downstream Hub, Cloudflare, Metricool, and
# fleet callers can require an approved, unexpired record before writing.
#
# The rules are in docs/ledger.md; scripts/test_action_ledger.rb checks them.

require "fileutils"
require "json"
require "optparse"
require "securerandom"
require "time"
require_relative "store_paths"

ROOT = StorePaths::ROOT
# local/ in a checkout; an installed build keeps the ledger in the state folder, past updates.
DEFAULT_LEDGER_ROOT = StorePaths.local("action-ledger")
LEDGER_ROOT = ENV.fetch("AGENT_CONFIGS_LEDGER_ROOT", DEFAULT_LEDGER_ROOT)
# The form of every id plan creates. Nothing else is accepted as --id.
LEDGER_ID = /\Aledger-\d{8}T\d{6}Z-[0-9a-f]{8}\z/
# The longest approval window plan accepts, in seconds, unless
# AGENT_CONFIGS_LEDGER_TTL_CEILING sets another one.
DEFAULT_TTL_CEILING = 86_400

def fail_with(message)
  warn message
  exit 2
end

def ttl_ceiling
  value = ENV.fetch("AGENT_CONFIGS_LEDGER_TTL_CEILING", "")
  return DEFAULT_TTL_CEILING if value.empty?
  fail_with "AGENT_CONFIGS_LEDGER_TTL_CEILING must be a positive number of seconds" unless value.match?(/\A[1-9][0-9]*\z/)
  Integer(value, 10)
end

# Whether two paths name one directory: the same inode once it exists, the
# same expanded path before that.
def same_directory?(left, right)
  File.identical?(left, right) || File.expand_path(left) == File.expand_path(right)
end

# Test only: AGENT_CONFIGS_LEDGER_TEST_NOW fixes the clock to a Unix time in
# seconds, so that tests are deterministic. It is refused
# unless AGENT_CONFIGS_LEDGER_ROOT names a directory other than the default
# ledger, and it is refused when it is later than the real clock, so a window
# it opens never ends more than the TTL ceiling after the real time.
def test_clock
  value = ENV.fetch("AGENT_CONFIGS_LEDGER_TEST_NOW", "")
  return nil if value.empty?
  fail_with "AGENT_CONFIGS_LEDGER_TEST_NOW is for tests and needs AGENT_CONFIGS_LEDGER_ROOT" if ENV.fetch("AGENT_CONFIGS_LEDGER_ROOT", "").empty?
  fail_with "AGENT_CONFIGS_LEDGER_TEST_NOW is for tests and does not apply to the default ledger" if same_directory?(LEDGER_ROOT, DEFAULT_LEDGER_ROOT)
  fail_with "AGENT_CONFIGS_LEDGER_TEST_NOW must be a Unix time in seconds" unless value.match?(/\A[0-9]+\z/)
  seconds = Integer(value, 10)
  fail_with "AGENT_CONFIGS_LEDGER_TEST_NOW must not be later than the real clock" if seconds > Time.now.to_i
  Time.at(seconds).utc
end

TEST_CLOCK = test_clock

command = ARGV.shift || "list"
options = { json: false, confirm: false, ttl: 1800, action: nil, target: nil, reason: nil, id: nil, result: nil }
parser = OptionParser.new do |parser|
  parser.banner = "Usage: action-ledger.rb plan|approve|complete|cancel|list [options]"
  parser.on("--json") { options[:json] = true }
  parser.on("--confirm", "required to approve an action") { options[:confirm] = true }
  parser.on("--action ACTION") { |value| options[:action] = value }
  parser.on("--target TARGET") { |value| options[:target] = value }
  parser.on("--reason REASON") { |value| options[:reason] = value }
  parser.on("--id ID") { |value| options[:id] = value }
  parser.on("--result RESULT") { |value| options[:result] = value }
  parser.on("--ttl SECONDS", Integer) { |value| options[:ttl] = value }
  parser.on("--help") { puts parser; exit 0 }
end
begin
  parser.parse!
rescue OptionParser::ParseError => error
  fail_with error.message
end

# A command reads the clock once, so every time it checks and records agrees.
def now
  @now ||= TEST_CLOCK || Time.now.utc
end

def require_id(id)
  fail_with "--id is required" if id.to_s.empty?
  fail_with "--id must be an id that plan returned: #{id.inspect}" unless LEDGER_ID.match?(id)
  id
end

def inside_root?(path)
  root = File.realpath(LEDGER_ROOT)
  File.realpath(path).start_with?(root + File::SEPARATOR)
rescue SystemCallError
  false
end

def path_for(id)
  File.join(LEDGER_ROOT, "#{require_id(id)}.json")
end

def load_record(id)
  path = path_for(id)
  fail_with "ledger record not found: #{id}" unless File.file?(path)
  fail_with "ledger record is outside the ledger root: #{id}" unless inside_root?(path)
  record = JSON.parse(File.read(path))
  # save_record writes to the file that the record's id field names, so a
  # record is used only from the file of its own id.
  fail_with "ledger record #{id} holds another id" unless record.is_a?(Hash) && record["id"] == id
  record
rescue JSON::ParserError => error
  fail_with "ledger record is invalid: #{error.message}"
end

def save_record(record)
  path = path_for(record.fetch("id"))
  temporary = "#{path}.tmp-#{Process.pid}-#{SecureRandom.hex(4)}"
  # O_EXCL never follows a link that is already at the temporary path.
  File.open(temporary, File::WRONLY | File::CREAT | File::EXCL, 0o600) do |file|
    file.write(JSON.pretty_generate(record) + "\n")
  end
  File.rename(temporary, path)
end

# Every command that writes holds an exclusive lock on the ledger from the
# moment it loads a record until it has saved it, so that two commands on one
# record cannot interleave and lose a write.
def with_ledger_lock
  StorePaths.prepare_state_dir if LEDGER_ROOT == DEFAULT_LEDGER_ROOT
  FileUtils.mkdir_p(LEDGER_ROOT)
  flags = File::RDWR | File::CREAT
  flags |= File::NOFOLLOW if defined?(File::NOFOLLOW)
  lock = begin
    File.open(File.join(LEDGER_ROOT, ".ledger.lock"), flags, 0o600)
  rescue Errno::ELOOP
    fail_with "the ledger lock is a symbolic link"
  end
  begin
    lock.flock(File::LOCK_EX)
    yield
  ensure
    lock.close
  end
end

# approve and complete save a record they find past its window as expired,
# then fail. A record that no command touches keeps its status after the
# window closes, so a caller must check expires_at as well as status.
def refuse_if_expired(record)
  return if Time.parse(record.fetch("expires_at")) > now
  record["status"] = "expired"
  save_record(record)
  fail_with "approval window expired"
end

def emit(value, json)
  puts(json ? JSON.pretty_generate(value) : value.inspect)
end

case command
when "plan"
  fail_with "--action is required" if options[:action].to_s.empty?
  fail_with "--target is required" if options[:target].to_s.empty?
  fail_with "--reason is required" if options[:reason].to_s.empty?
  fail_with "--ttl must be positive" unless options[:ttl].positive?
  fail_with "--ttl must be at most #{ttl_ceiling} seconds" if options[:ttl] > ttl_ceiling
  record = with_ledger_lock do
    timestamp = now
    id = "ledger-#{timestamp.strftime("%Y%m%dT%H%M%SZ")}-#{SecureRandom.hex(4)}"
    fail_with "ledger id is already taken; plan again" if File.exist?(path_for(id)) || File.symlink?(path_for(id))
    planned = {
      "schema_version" => 1,
      "id" => id,
      "action" => options[:action],
      "target" => options[:target],
      "reason" => options[:reason],
      "requested_at" => timestamp.iso8601,
      "requested_by" => ENV.fetch("USER", "unknown"),
      "status" => "pending",
      "requires_confirmation" => true,
      "expires_at" => (timestamp + options[:ttl]).iso8601,
      "approved_at" => nil,
      "completed_at" => nil,
      "result" => nil,
    }
    save_record(planned)
    planned
  end
  emit(record, options[:json])
when "approve"
  id = require_id(options[:id])
  fail_with "approval requires --confirm" unless options[:confirm] == true
  record = with_ledger_lock do
    loaded = load_record(id)
    fail_with "only pending actions can be approved" unless loaded["status"] == "pending"
    refuse_if_expired(loaded)
    loaded["status"] = "approved"
    loaded["approved_at"] = now.iso8601
    loaded["approved_by"] = ENV.fetch("USER", "unknown")
    save_record(loaded)
    loaded
  end
  emit(record, options[:json])
when "complete"
  id = require_id(options[:id])
  record = with_ledger_lock do
    loaded = load_record(id)
    fail_with "only approved actions can be completed" unless loaded["status"] == "approved"
    refuse_if_expired(loaded)
    loaded["status"] = "completed"
    loaded["completed_at"] = now.iso8601
    loaded["result"] = options[:result] unless options[:result].to_s.empty?
    save_record(loaded)
    loaded
  end
  emit(record, options[:json])
when "cancel"
  id = require_id(options[:id])
  record = with_ledger_lock do
    loaded = load_record(id)
    fail_with "terminal action cannot be cancelled" if %w[completed cancelled expired].include?(loaded["status"])
    loaded["status"] = "cancelled"
    loaded["cancelled_at"] = now.iso8601
    save_record(loaded)
    loaded
  end
  emit(record, options[:json])
when "list"
  records = Dir[File.join(LEDGER_ROOT, "ledger-*.json")].filter_map do |path|
    id = File.basename(path, ".json")
    next unless LEDGER_ID.match?(id) && inside_root?(path)
    record = JSON.parse(File.read(path)) rescue nil
    record if record.is_a?(Hash) && record["id"] == id
  end.sort_by { |record| record.fetch("requested_at", "") }.reverse
  emit(records, options[:json])
else
  fail_with "unknown ledger command: #{command}"
end
