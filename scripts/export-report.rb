#!/usr/bin/env ruby

# Write a portable, redacted operator evidence bundle. It deliberately runs
# probes rather than copying native client state, so the result can move to a
# different machine without moving OAuth sessions, device identities, or keys.

require "digest"
require "fileutils"
require "json"
require "optparse"
require "open3"
require "time"
require_relative "process_helpers"
require_relative "store_paths"

ROOT = StorePaths::ROOT
# The files of a report. Into an existing folder these are written, and nothing else is touched.
REPORT_FILES = %w[readiness.json conformance.json harness-smoke.json operator-contract.yaml manifest.json].freeze
options = { json: false, from_1password: false, deploy: false, force: false, output: nil, timeout: 30 }
OptionParser.new do |parser|
  parser.banner = "Usage: export-report.rb [--json] [--from-1password] [--deploy] [--force] [--output PATH]"
  parser.on("--json") { options[:json] = true }
  parser.on("--from-1password") { options[:from_1password] = true }
  parser.on("--deploy") { options[:deploy] = true }
  parser.on("--force", "write into an existing folder, replacing #{REPORT_FILES.join(", ")}") { options[:force] = true }
  parser.on("--output PATH") do |value|
    # "" would expand to the current folder, which a script with an unset variable does not mean.
    abort "--output needs a path" if value.empty?

    options[:output] = File.expand_path(value)
  end
  parser.on("--timeout SECONDS", Integer) { |value| options[:timeout] = value }
  parser.on("--help") { puts parser; exit 0 }
end.parse!

def run_json(script, args, timeout_seconds)
  runner = case script
           when "conformance.rb" then [File.join(ROOT, "bin", "agentctl"), "conformance"]
           when "harness-smoke.rb" then [File.join(ROOT, "bin", "agentctl"), "harness-smoke"]
           else [RbConfig.ruby, File.join(ROOT, "scripts", script)]
           end
  output, error, status = AgentConfigProcess.capture_with_timeout([*runner, "--json", *args], timeout_seconds)
  payload = JSON.parse(output) rescue nil
  return [payload, error, status&.success?] if payload.is_a?(Hash)

  [{ "schema_version" => 1, "summary" => { "error" => 1 }, "error" => status.nil? ? "timed out" : "no JSON returned" }, error, false]
end

timestamp = Time.now.utc.strftime("%Y%m%dT%H%M%SZ")
output_root = options[:output] || StorePaths.local("reports", timestamp)
# Nothing is written inside the install, or into a folder that holds it, even with --force.
if StorePaths::INSTALLED
  install = StorePaths.install_folder
  if StorePaths.within?(output_root, install) || StorePaths.within?(install, output_root)
    abort "refusing to write #{output_root}: it is inside the installed Agent Sync or holds it; give --output an absolute path elsewhere"
  end
end
StorePaths.prepare_state_dir unless options[:output]
# --force lets the report into an existing folder. It never removes the folder or anything else in it.
if File.exist?(output_root)
  abort "refusing to write into #{output_root}: it is not a folder" unless File.directory?(output_root)
  abort "refusing to write into #{output_root}, which exists; choose a new --output, or pass --force to replace #{REPORT_FILES.join(", ")} in it" unless options[:force]
end
FileUtils.mkdir_p(output_root)

# --output has been read against the caller's folder. The probes run from Agent Sync: some of the
# tools they call read config from the folder they start in.
Dir.chdir(ROOT)

probe_args = []
probe_args << "--from-1password" if options[:from_1password]
probe_args << "--deploy" if options[:deploy]
readiness, readiness_error, readiness_ok = run_json("readiness.rb", probe_args, [options[:timeout], 120].max)
conformance, conformance_error, conformance_ok = run_json("conformance.rb", [], [options[:timeout], 90].max)
smoke, smoke_error, smoke_ok = run_json("harness-smoke.rb", [], [options[:timeout], 90].max)

files = {
  "readiness.json" => readiness,
  "conformance.json" => conformance,
  "harness-smoke.json" => smoke,
}
# A file is replaced, not written into, so a link in its place is not followed.
def replace_file(path, content)
  FileUtils.rm_f(path)
  File.binwrite(path, content)
end
# Read before anything is replaced: --output may be the folder the contract comes from.
contract = File.binread(File.join(ROOT, "integrations", "operator-contract.yaml"))
files.each { |name, payload| replace_file(File.join(output_root, name), JSON.pretty_generate(payload) + "\n") }
replace_file(File.join(output_root, "operator-contract.yaml"), contract)

git_commit, _git_error, git_status = Open3.capture3("git", "rev-parse", "HEAD", chdir: ROOT)
git_branch, _branch_error, branch_status = Open3.capture3("git", "branch", "--show-current", chdir: ROOT)
manifest = {
  "schema_version" => 1,
  "created_at" => Time.now.utc.iso8601,
  "redacted" => true,
  "native_state_included" => false,
  "credential_values_included" => false,
  "store_commit" => git_status.success? ? git_commit.strip : nil,
  "store_branch" => branch_status.success? ? git_branch.strip : nil,
  "probe_status" => {
    "readiness" => readiness_ok,
    "conformance" => conformance_ok,
    "harness_smoke" => smoke_ok,
    "stderr_present" => ![readiness_error, conformance_error, smoke_error].all?(&:empty?),
  },
  "files" => files.keys.concat(["operator-contract.yaml"]).map do |name|
    path = File.join(output_root, name)
    { "path" => name, "bytes" => File.size(path), "sha256" => Digest::SHA256.file(path).hexdigest }
  end,
}
replace_file(File.join(output_root, "manifest.json"), JSON.pretty_generate(manifest) + "\n")

result = { "ok" => readiness_ok && conformance_ok && smoke_ok, "output" => output_root, "manifest" => manifest }
if options[:json]
  puts JSON.pretty_generate(result)
else
  puts "Created redacted operator evidence bundle: #{output_root}"
  puts "Files: #{manifest["files"].length}; native state and credential values were not copied."
end
exit 1 unless result["ok"]
