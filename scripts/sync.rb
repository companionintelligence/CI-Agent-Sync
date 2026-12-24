#!/usr/bin/env ruby

require "digest"
require "fileutils"
require "json"
require "open3"
require "optparse"
require "pathname"
require "yaml"
require_relative "path_containment"
require_relative "store_paths"

STORE_ROOT = File.expand_path("..", __dir__)
MANIFEST_PATH = File.join(STORE_ROOT, "sync", "manifest.yaml")
DEFAULT_TARGETS_PATH = StorePaths.targets_file

options = {
  apply: false,
  backup: true,
  json: false,
  prune: false,
  targets: DEFAULT_TARGETS_PATH,
  explicit_targets: [],
}

OptionParser.new do |parser|
  parser.banner = "Usage: sync.rb [--apply] [--prune] [--no-backup] [--backup-dir PATH] [--target PATH ...] [--targets FILE] [--json]"
  parser.on("--apply", "Apply the reviewed plan") { options[:apply] = true }
  parser.on("--prune", "Apply explicit manifest deletions") { options[:prune] = true }
  parser.on("--no-backup", "Do not create a rollback backup before applying") { options[:backup] = false }
  parser.on("--backup-dir PATH", "Write rollback backups under PATH, a new folder for each run") { |value| options[:backup_dir] = File.expand_path(value) }
  parser.on("--target PATH", "Sync one target repository") { |value| options[:explicit_targets] << value }
  parser.on("--targets FILE", "Read machine-local targets from FILE") { |value| options[:targets] = File.expand_path(value) }
  parser.on("--json", "Print machine-readable results") { options[:json] = true }
  parser.on("--help") do
    puts parser
    puts "Without --target or --targets, the targets are read from #{DEFAULT_TARGETS_PATH}"
    puts "Exit 3: no target to sync, or one skipped for uncommitted changes or a detached HEAD."
    exit 0
  end
end.parse!

abort "--prune requires --apply" if options[:prune] && !options[:apply]

def load_yaml(path)
  YAML.safe_load(File.read(path), aliases: false) || {}
end

def expand_path(value)
  value.to_s
    .gsub("${STORE_ROOT}", STORE_ROOT)
    .gsub("${HOME}", Dir.home)
    .gsub("${CI_ROOT}", ENV.fetch("CI_ROOT", File.join(Dir.home, "devel", "ci")))
end

def relative_safe?(path)
  value = path.to_s
  !value.empty? && !Pathname.new(value).absolute? && !value.split("/").include?("..")
end

def git_status(path)
  output, _error, status = Open3.capture3("git", "-C", path, "status", "--porcelain", "--branch")
  return nil unless status.success?

  lines = output.lines.map(&:chomp)
  branch_line = lines.shift.to_s
  {
    dirty: lines.any? { |line| !line.empty? },
    detached: branch_line.include?("HEAD (no branch)"),
  }
rescue Errno::ENOENT
  nil
end

def sha256(path)
  Digest::SHA256.file(path).hexdigest
end

def backup_existing!(source, destination, seen)
  return if seen.include?(source) || !File.exist?(source)

  # A copy that is there already holds older contents, and is never written over.
  copy = destination
  number = 0
  copy = "#{destination}.#{number += 1}" while File.exist?(copy) || File.symlink?(copy)
  FileUtils.mkdir_p(File.dirname(copy))
  FileUtils.cp_r(source, copy)
  seen << source
end

def target_policy(target_root, target_entry, manifest)
  policy = (target_entry["policy"] || {}).dup
  local_path = File.join(target_root, manifest.dig("policy", "target_policy_file").to_s)
  if File.file?(local_path)
    local = load_yaml(local_path)
    abort "target policy version must be 1: #{local_path}" if local.is_a?(Hash) && local.key?("version") && local["version"] != 1
    policy.merge!(local) if local.is_a?(Hash)
  end
  policy["groups"] ||= manifest.dig("policy", "default_groups") || []
  policy
end

def select_items(manifest, policy)
  selected_groups = Array(policy["groups"])
  excluded = Array(policy["exclude"])
  included = Array(policy["include"])
  overrides = policy["overrides"].is_a?(Hash) ? policy["overrides"] : {}

  manifest.fetch("items").select do |item|
    id = item.fetch("id")
    selected = Array(item["groups"]).any? { |group| selected_groups.include?(group) }
    selected = true if included.include?(id)
    selected = false if excluded.include?(id)
    selected = overrides[id] if overrides.key?(id) && [true, false].include?(overrides[id])
    selected
  end
end

def validate_item!(item)
  %w[id source destination groups].each do |key|
    abort "sync manifest item missing #{key}: #{item.inspect}" unless item.key?(key)
  end
  abort "unsafe source path for #{item["id"]}" unless relative_safe?(item["source"])
  abort "unsafe destination path for #{item["id"]}" unless relative_safe?(item["destination"])
  if item["source"].match?(%r{(^|/)(agents|providers/\.env|\.env|auth|credentials)(/|\.|$)}i)
    abort "native state cannot be synced: #{item["id"]}"
  end
end

manifest = load_yaml(MANIFEST_PATH)
abort "sync manifest version must be 1" unless manifest["version"] == 1
manifest.fetch("items").each { |item| validate_item!(item) }
item_ids = manifest.fetch("items").map { |item| item.fetch("id") }
abort "duplicate sync manifest item id" unless item_ids.uniq.length == item_ids.length

target_entries = if options[:explicit_targets].any?
                   options[:explicit_targets].map do |path|
                     { "name" => File.basename(File.expand_path(path)), "path" => path, "policy" => {} }
                   end
                 elsif File.file?(options[:targets])
                   config = load_yaml(options[:targets])
                   abort "targets file version must be 1" unless config["version"] == 1
                   Array(config["targets"])
                 else
                   []
                 end

if target_entries.empty?
  example = File.join(STORE_ROOT, "sync", "targets.yaml.example")
  file = options[:targets]
  if StorePaths::INSTALLED
    # The state folder is made, so the copy the message asks for works.
    StorePaths.prepare_state_dir if file == DEFAULT_TARGETS_PATH
  else
    example, file = [example, file].map { |path| path.delete_prefix("#{STORE_ROOT}/") }
  end
  message = "No targets configured. Copy #{example} to #{file} or pass --target PATH."
  summary = { "total" => 0, "eligible" => 0, "changed" => 0, "skipped" => 0, "failed" => 0, "by_status" => {} }
  puts(options[:json] ? JSON.generate("apply" => options[:apply], "prune" => options[:prune], "targets" => [], "summary" => summary, "message" => message) : message)
  exit 3
end

# One folder per run, so a later run cannot replace what an earlier one kept.
run = "#{Time.now.utc.strftime("%Y%m%d-%H%M%S")}-#{Process.pid}"
backup_root = options[:backup_dir] ? File.join(options[:backup_dir], run) : StorePaths.local("sync-backups", run)

results = []
target_entries.each do |entry|
  name = entry.fetch("name") { File.basename(expand_path(entry.fetch("path"))) }
  target_root = File.expand_path(expand_path(entry.fetch("path")))
  result = { "name" => name, "path" => target_root, "status" => "planned", "changes" => [], "skipped" => [], "refused" => [] }

  unless Dir.exist?(target_root)
    result["status"] = "missing"
    result["skipped"] << "target directory does not exist"
    results << result
    next
  end

  git = git_status(target_root)
  if git.nil?
    result["status"] = "not-git"
    result["skipped"] << "target is not a Git checkout"
    results << result
    next
  end
  if git[:dirty]
    result["status"] = "skipped-dirty"
    result["skipped"] << "target has uncommitted changes"
    results << result
    next
  end
  if git[:detached]
    result["status"] = "skipped-detached"
    result["skipped"] << "target is detached"
    results << result
    next
  end

  # Sync writes only to real files and folders inside the target. A path that leads
  # through a symbolic link, .agent-configs itself included, refuses the whole target.
  policy_file = manifest.dig("policy", "target_policy_file").to_s
  if (reason = PathContainment.refusal(target_root, policy_file))
    result["status"] = "refused"
    result["refused"] << { "id" => "target-policy", "destination" => policy_file, "reason" => reason }
    results << result
    next
  end

  policy = target_policy(target_root, entry, manifest)
  if policy["enabled"] == false
    result["status"] = "disabled"
    results << result
    next
  end

  # Targets in different places can have the same name, so the path is part of the folder's.
  target_id = "#{name.gsub(/[^A-Za-z0-9_.-]/, "_")}-#{Digest::SHA256.hexdigest(target_root)[0, 8]}"
  backup_seen = []

  # Plan every path first, so a refusal stops the target before anything is written.
  copies = []
  select_items(manifest, policy).each do |item|
    source = File.join(STORE_ROOT, item.fetch("source"))
    destination = File.join(target_root, item.fetch("destination"))
    unless File.file?(source)
      result["status"] = "invalid"
      result["skipped"] << "missing source: #{item["source"]}"
      next
    end
    if (reason = PathContainment.refusal(target_root, item.fetch("destination")))
      result["refused"] << { "id" => item["id"], "destination" => item["destination"], "reason" => reason }
      next
    end
    next if File.file?(destination) && sha256(source) == sha256(destination)

    result["changes"] << {
      "id" => item["id"],
      "version" => item.fetch("version", 1),
      "source" => item["source"],
      "destination" => item["destination"],
      "action" => File.file?(destination) ? "update" : "add",
    }
    copies << [source, destination, item.fetch("destination")]
  end

  deletions = []
  if options[:prune]
    Array(manifest["deletions"]).each do |deletion|
      destination = deletion.fetch("destination")
      abort "unsafe deletion path: #{destination}" unless relative_safe?(destination)
      if (reason = PathContainment.refusal(target_root, destination))
        result["refused"] << { "id" => "deletion/#{destination}", "destination" => destination, "reason" => reason }
        next
      end
      target = File.join(target_root, destination)
      next unless File.exist?(target)

      result["changes"] << {
        "id" => "deletion/#{destination}",
        "action" => "delete",
        "destination" => destination,
        "reason" => deletion["reason"],
      }
      deletions << [target, destination]
    end
  end

  if result["refused"].any?
    result["status"] = "refused"
    result["changes"] = []
    results << result
    next
  end

  result["backup"] = File.join(backup_root, target_id) if options[:apply] && options[:backup]
  if options[:apply]
    StorePaths.prepare_state_dir if options[:backup] && !options[:backup_dir]
    copies.each do |source, destination, relative|
      if options[:backup] && File.exist?(destination)
        backup_destination = File.join(backup_root, target_id, relative)
        backup_existing!(destination, backup_destination, backup_seen)
      end
      FileUtils.mkdir_p(File.dirname(destination))
      FileUtils.cp(source, destination)
    end
    deletions.each do |target, relative|
      if options[:backup]
        backup_destination = File.join(backup_root, target_id, relative)
        backup_existing!(target, backup_destination, backup_seen)
      end
      FileUtils.rm_rf(target)
    end
  end

  result["status"] = "applied" if options[:apply] && result["changes"].any?
  results << result
end

by_status = results.group_by { |result| result.fetch("status") }.transform_values(&:length)
eligible = by_status.values_at("planned", "applied").compact.sum
skipped = by_status.values_at("skipped-dirty", "skipped-detached", "disabled").compact.sum
failed = results.length - eligible - skipped
summary = {
  "total" => results.length,
  "eligible" => eligible,
  "changed" => results.count { |result| %w[planned applied].include?(result["status"]) && result["changes"].any? },
  "skipped" => skipped,
  "failed" => failed,
  "by_status" => by_status,
}

unless options[:json]
  puts(options[:apply] ? "Applied reviewed agent-config sync" : "Agent-config sync plan (dry run)")
  results.each do |result|
    puts "  #{result["name"]} — #{result["status"]} — #{result["path"]}"
    result["changes"].each do |change|
      puts "    #{change["action"]}: #{change["destination"]} (#{change["id"]})"
    end
    puts "    replaced files are kept in #{result["backup"]}" if result["backup"] && File.directory?(result["backup"])
    result["refused"].each { |refusal| puts "    refused: #{refusal["destination"]} (#{refusal["reason"]})" }
    puts "    note: sync writes nothing to this target until every refused path is a real file or folder inside it" if result["status"] == "refused"
    result["skipped"].each { |reason| puts "    note: #{reason}" }
  end
  puts "Targets: #{eligible} eligible, #{summary['changed']} with changes, #{skipped} skipped, #{failed} failed"
else
  puts JSON.pretty_generate("apply" => options[:apply], "prune" => options[:prune], "targets" => results, "summary" => summary)
end

exit 1 if failed.positive?
# An explicit per-repo opt-out is expected. Dirty/detached targets and a plan
# with no eligible targets are incomplete, including when the other targets succeeded.
exit 3 if eligible.zero? || by_status.key?("skipped-dirty") || by_status.key?("skipped-detached")
