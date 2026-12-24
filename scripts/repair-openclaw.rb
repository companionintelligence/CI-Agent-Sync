#!/usr/bin/env ruby

# Repair only schema drift and references to an unavailable optional plugin.
# Without --apply this only lists what it would remove. It never prints a value:
# the config can contain credentials. --apply keeps a private copy of the
# original first, and the write is atomic.

require "json"

USAGE = <<~TEXT
  Usage: agentctl repair openclaw [--apply]
  Lists what a repair would remove from $OPENCLAW_CONFIG, or ~/.openclaw/openclaw.json, and writes nothing.
  --apply copies the original beside it, readable only by you, then rewrites the config.
  A current OpenClaw may accept these keys: `openclaw config validate` says whether it needs a repair.
TEXT

if ARGV.include?("--help") || ARGV.include?("-h")
  puts USAGE
  exit 0
end
unknown = ARGV - ["--apply"]
unless unknown.empty?
  warn "Unknown argument: #{unknown.first}\n#{USAGE}"
  exit 2
end
apply = ARGV.include?("--apply")

path = File.expand_path(ENV.fetch("OPENCLAW_CONFIG", File.join(Dir.home, ".openclaw", "openclaw.json")))
abort "OpenClaw config not found: #{path}" unless File.file?(path)

original = File.binread(path)
text = original.dup.force_encoding(Encoding::UTF_8)
# A string that is not UTF-8 cannot be written back, and the error Ruby raises for it quotes it.
abort "#{path} is not valid UTF-8; nothing was changed" unless text.valid_encoding?

data = begin
  JSON.parse(text)
rescue JSON::ParserError
  # The parser's own message quotes the file, which can hold keys.
  nil
end
abort "#{path} is not a plain JSON object; nothing was changed" unless data.is_a?(Hash)

def at(node, *names)
  names.reduce(node) { |value, name| value.is_a?(Hash) ? value[name] : nil }
end

removed = []
notes = []

[
  %w[agents defaults mediaModels],
  %w[agents entries],
  %w[auth profiles github-copilot:github],
  %w[plugins entries github-copilot],
  %w[plugins entries google],
  %w[meta migrations],
].each do |*parents, key|
  parent = at(data, *parents)
  next unless parent.is_a?(Hash) && parent.key?(key)

  parent.delete(key)
  removed << [*parents, key].join(".")
end

allow = at(data, "plugins", "allow")
if allow.is_a?(Array)
  unavailable = allow & %w[github-copilot google]
  if !unavailable.empty? && (allow - unavailable).empty?
    notes << "plugins.allow stays as it is: emptied, it would let every plugin load"
  elsif !unavailable.empty?
    data["plugins"]["allow"] = allow - unavailable
    removed << "plugins.allow: #{unavailable.join(", ")}"
  end
end

# In a current config the map of models holds aliases and settings and does not restrict which may
# run, so its names are not made into an allowlist, and one the user wrote is not widened. A config
# with no modelPolicy may predate that, so the loss of the restriction is said.
models = at(data, "agents", "defaults", "models")
if models.is_a?(Hash)
  data["agents"]["defaults"].delete("models")
  removed << "agents.defaults.models (its names, aliases and settings go; agents.defaults.modelPolicy stays as it is)"
  unless models.empty? || at(data, "agents", "defaults", "modelPolicy")
    notes << "There is no agents.defaults.modelPolicy: in a config OpenClaw has not migrated, that map is the model allowlist, and without it any model may run."
  end
end

model = at(data, "agents", "defaults", "model")
fallbacks = at(model, "fallbacks")
if fallbacks.is_a?(Array)
  usable = fallbacks.reject { |name| name.to_s.start_with?("github-copilot/") }
  if usable != fallbacks
    usable.empty? ? model.delete("fallbacks") : model["fallbacks"] = usable
    removed << "agents.defaults.model.fallbacks: the github-copilot/ models"
  end
end

google = at(data, "models", "providers", "google")
if google.is_a?(Hash) && Array(google["models"]).empty?
  data["models"]["providers"].delete("google")
  removed << "models.providers.google (it names no models)"
end

skills = at(data, "skills", "entries")
if skills.is_a?(Hash)
  skills.each do |skill, entry|
    next unless entry.is_a?(Hash) && entry.key?("apiKey")

    entry.delete("apiKey")
    removed << "skills.entries.#{skill}.apiKey"
  end
end

unless removed.empty?
  # Written out here, so that a value which cannot be (a lone surrogate escape) stops the run before
  # anything is copied, without the message that quotes it.
  rewritten = begin
    "#{JSON.pretty_generate(data)}\n"
  rescue StandardError
    abort "#{path} holds a string that is not valid UTF-8; nothing was changed"
  end
  # OpenClaw's config is JSON5, and comments are read but not written back. Strings are matched
  # first, so a // inside one is not taken for a comment.
  if text.scan(%r{"(?:[^"\\]++|\\.)*+"|(//|/\*)}).any?(&:first)
    notes << "The rewrite drops the file's comments; the copy of the original keeps them."
  end
end

if removed.empty? || !apply
  puts(removed.empty? ? "No repair needed: #{path}" : "A repair would remove from #{path}:")
  removed.each { |item| puts "  #{item}" }
  notes.each { |note| puts note }
  puts "Nothing was written. Check `openclaw config validate` first; --apply removes these and keeps a copy of the original." unless removed.empty?
  exit 0
end

# The original holds what is about to go, keys included, so only its owner may read the copy.
create = File::WRONLY | File::CREAT | File::EXCL
backup = "#{path}.agentctl-#{Time.now.utc.strftime("%Y%m%dT%H%M%SZ")}-#{Process.pid}.bak"
File.open(backup, create, 0o600) do |file|
  file.binmode
  file.write(original)
  file.fsync
end

# A linked config stays a link: the file it names is replaced, and keeps its mode.
real = File.realpath(path)
temporary = "#{real}.agentctl-tmp-#{Process.pid}"
begin
  File.open(temporary, create, 0o600) do |file|
    file.write(rewritten)
    file.chmod(File.stat(real).mode & 0o777)
    file.fsync
  end
  File.rename(temporary, real)
ensure
  File.delete(temporary) if File.exist?(temporary)
end

puts "Repaired #{path}:"
removed.each { |item| puts "  removed #{item}" }
notes.each { |note| puts note }
puts "The original is in #{backup}; copy it back to undo."
