# Modified for Triune.
require "json"

# Picks the simulator for the `simulator` lane from `xcrun simctl list devices available --json`.
module TriuneSimulator
  module_function

  # An explicit `device:` option wins over TRIUNE_IOS_SIMULATOR; blanks mean unset.
  def requested_name(option, env)
    [option, env].map { |value| value.to_s.strip }.find { |value| !value.empty? }
  end

  # Prefer a booted iPhone that can run the app, then the newest compatible runtime.
  def default_iphone(simctl_json)
    runtimes = JSON.parse(simctl_json).fetch("devices").select do |runtime, _|
      major = runtime[/\.SimRuntime\.iOS-(\d+)(?:-|\z)/, 1]
      major && major.to_i >= 26
    end
    runtimes = runtimes.sort_by { |runtime, _| runtime[/iOS-([\d-]+)\z/, 1].to_s.split("-").map(&:to_i) }.reverse
    iphones = runtimes.flat_map { |_, devices| devices.select { |device| device["name"].start_with?("iPhone") } }
    iphones.find { |device| device["state"] == "Booted" } || iphones.first
  end
end
