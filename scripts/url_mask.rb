# An endpoint address as it may be printed or recorded: no user name or password, no query
# value, no fragment and nothing in its path that has the shape of a key. The same rules as
# cutShort, maskUrl and maskUrlsIn in src/core.ts.
module UrlMask
  HIDDEN = "[REDACTED]"
  # A long run of mixed case and digits in a URL path is a token, not a name.
  TOKEN_RUN = /\A(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{16,}\z/
  # So is a longer run of letters and digits, as a hex key is, and a UUID.
  LONG_KEY = /\A(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{24,}\z/
  UUID = /[\dA-Fa-f]{8}-(?:[\dA-Fa-f]{4}-){3}[\dA-Fa-f]{12}/
  # What stands before the path of an address a message quotes with an ordinary @ in it.
  PLAIN_HOST = /\A(?:localhost|\[[\dA-Fa-f:.]+\]|(?:[\w\-]+\.)+[\w\-]+)(?::\d+)?\z/
  # An address inside other text. It ends at ASCII whitespace or a character fetch escapes in a
  # user name or password.
  URL_IN_TEXT = %r{[A-Za-z][A-Za-z0-9+.\-]{0,31}://[^\t\n\v\f\r "<>`]+}
  # What can close a sentence or a bracket round an address.
  AFTER_URL = ").,;:'}"
  # The scheme with its ://, what comes before the first / \ ? or #, and the rest.
  PARTS = %r{\A([A-Za-z][A-Za-z0-9+.\-]*://)?([^/\\?#]*)(.*)\z}m
  # Why a probe leaves a cut-short address alone.
  CUT_SHORT = "not asked: an @ comes after the host, as when a user name or password holds a bare / ? # or backslash (percent-encode those, or write an @ in a path as %40)"

  def self.parts(value)
    address = value.to_s
    address = address.scrub unless address.valid_encoding?
    address.match(PARTS).captures.map(&:to_s)
  end

  # Whether an @ comes after the address's host, as when a password or token holds a bare
  # / \ ? or #: what reads as the host is then part of a secret.
  def self.cut_short?(value)
    parts(value)[2].include?("@")
  end

  # Whether the @ in an address quoted by a message belongs to a path.
  def self.ordinary_at?(value)
    scheme, authority, tail = parts(value)
    scheme.match?(%r{file://\z}i) || (authority.match?(PLAIN_HOST) && !tail.match?(%r{[^/]@}))
  end

  # For a value known to be an address, so it takes one with no scheme too.
  def self.url(value)
    masked(value, cut_short?(value))
  end

  # `value` with its secrets hidden, or all of it after the scheme.
  def self.masked(value, hide_all)
    scheme, authority, tail = parts(value)
    return "#{scheme}#{HIDDEN}" if hide_all

    at = authority.rindex("@")
    host = at ? "#{HIDDEN}@#{authority[(at + 1)..-1]}" : authority
    path, query, fragment = tail.match(/\A([^?#]*)(\?[^#]*)?(#.*)?\z/m).captures
    path = path.split("/", -1).map { |part| key?(part) ? HIDDEN : part }.join("/")
    query &&= "?" + query[1..-1].split("&", -1).map { |pair| pair.empty? ? pair : hidden_pair(pair) }.join("&")
    "#{scheme}#{host}#{path}#{query}#{"##{HIDDEN}" if fragment}"
  end

  # A query pair keeps its name. One with no =, or nothing but = after the first, is all value.
  def self.hidden_pair(pair)
    named = (pair.index("=") || -1) + 1
    pair[named..-1].match?(/\A=*\z/) ? HIDDEN : "#{pair[0, named]}#{HIDDEN}"
  end

  # Whether a part of a path holds a key or a token rather than a name.
  def self.key?(part)
    said = part.gsub(/%([0-7][\dA-Fa-f])/) { Regexp.last_match(1).hex.chr }
    said.match?(UUID) || said.split(/[^A-Za-z0-9]+/).any? { |run| run.match?(TOKEN_RUN) || run.match?(LONG_KEY) }
  end

  # What a program printed, given the addresses it was configured with: it can quote one as it is,
  # spaces and all, or write another of its own.
  def self.quoted(value, *addresses)
    said = value.to_s
    said = said.scrub unless said.valid_encoding?
    # A program can quote one without its closing slash.
    forms = addresses.map(&:to_s).flat_map { |address| [address, address.sub(%r{/+\z}, "")] }
    forms.reject(&:empty?).sort_by { |address| -address.length }.each do |address|
      said = said.gsub(address) { url(address) }
    end
    text(said)
  end

  # `value` with every address in it masked. One with an ordinary @ in its path keeps the path.
  def self.text(value)
    text = value.to_s
    text = text.scrub unless text.valid_encoding?
    text.gsub(URL_IN_TEXT) do |found|
      cut = found.length
      cut -= 1 while AFTER_URL.include?(found[cut - 1])
      address = found[0, cut]
      "#{masked(address, cut_short?(address) && !ordinary_at?(address))}#{found[cut..-1]}"
    end
  end
end
