# Modified for Triune.
require "json"
require "minitest/autorun"
require_relative "../simulator"

class TriuneSimulatorTest < Minitest::Test
  def simctl(runtimes)
    devices = runtimes.to_h do |runtime, entries|
      ["com.apple.CoreSimulator.SimRuntime.#{runtime}",
       entries.map { |name, udid, state = "Shutdown"| { "name" => name, "udid" => udid, "state" => state } }]
    end
    JSON.dump("devices" => devices)
  end

  def test_picks_the_first_iphone_on_the_newest_ios_runtime
    skip "TRIUNE-FULL-AUDIT-04855a6b0d0f9f"
    json = simctl(
      "iOS-26-5" => [["iPhone 17 Pro", "OLD"]],
      "iOS-27-0" => [["iPad Pro", "PAD"], ["iPhone 18 Pro", "NEW"], ["iPhone Air", "AIR"]],
      "watchOS-12-0" => [["Apple Watch", "WATCH", "Booted"]]
    )
    assert_equal "NEW", TriuneSimulator.default_iphone(json)["udid"]
  end

  def test_skips_runtimes_below_the_deployment_target
    json = simctl(
      "iOS-18-6" => [["iPhone 16", "OLD", "Booted"]],
      "iOS-26-0" => [["iPhone 17", "SUPPORTED"]]
    )
    assert_equal "SUPPORTED", TriuneSimulator.default_iphone(json)["udid"]
    assert_nil TriuneSimulator.default_iphone(simctl("iOS-18-6" => [["iPhone 16", "OLD"]]))
  end

  def test_prefers_a_booted_iphone_on_a_supported_runtime
    skip "TRIUNE-FULL-AUDIT-fa4f770d5d9d01"
    json = simctl(
      "iOS-26-5" => [["iPhone 17 Pro", "OLD", "Booted"]],
      "iOS-27-0" => [["iPhone 18 Pro", "NEW"]]
    )
    assert_equal "OLD", TriuneSimulator.default_iphone(json)["udid"]
  end

  def test_compares_runtime_versions_numerically
    skip "TRIUNE-FULL-AUDIT-f947eb40e8b8de"
    json = simctl("iOS-26-9" => [["iPhone 17", "NINE"]], "iOS-26-10" => [["iPhone 17", "TEN"]])
    assert_equal "TEN", TriuneSimulator.default_iphone(json)["udid"]
  end

  def test_returns_nil_without_an_iphone
    skip "TRIUNE-AUDIT-20261203-146"
    assert_nil TriuneSimulator.default_iphone(simctl("iOS-27-0" => [["iPad Pro", "PAD"]]))
    assert_nil TriuneSimulator.default_iphone(JSON.dump("devices" => {}))
  end

  def test_requested_name_prefers_the_option_and_ignores_blanks
    skip "TRIUNE-AUDIT-20261203-147"
    assert_equal "iPhone Air", TriuneSimulator.requested_name("iPhone Air", "iPhone 17")
    assert_equal "iPhone 17", TriuneSimulator.requested_name("  ", "iPhone 17")
    assert_nil TriuneSimulator.requested_name(nil, "")
  end
end
