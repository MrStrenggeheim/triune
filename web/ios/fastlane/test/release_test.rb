# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
require "minitest/autorun"
require "minitest/mock"

# Run the lane blocks with local substitutes for every external action.
class ReleaseLanes
  module UI
    def self.user_error!(message)
      raise ArgumentError, message
    end

    def self.message(_message); end
    def self.confirm(_prompt); end
  end

  module Spaceship
    module ConnectAPI
      class App
        def self.find(_identifier); end
      end
    end
  end

  def self.default_platform(_name); end
  def self.desc(_description); end

  def self.platform(_name)
    yield
  end

  def self.lane(name, &block)
    define_method(name, &block)
  end

  def self.private_lane(name, &block)
    lane(name, &block)
  end

  path = File.expand_path("../Fastfile", __dir__)
  class_eval(File.read(path), path)

  attr_accessor :fail_command
  attr_reader :events, :archive, :upload, :listing

  def lane_context
    @lane_context ||= {}
  end

  def initialize
    @events = []
  end

  def triune_fetch_env(name)
    { "TRIUNE_APPLE_TEAM_ID" => "ABCDEFGHIJ", "TRIUNE_APP_COPYRIGHT" => "2026 Fixture" }.fetch(name)
  end

  def triune_run_command(_label, command, chdir:)
    @events << command
    raise ArgumentError, "check failed" if fail_command && command.include?(fail_command)
  end

  def build_app(options)
    @archive = options
    @events << :export
    "export.ipa"
  end

  def get_version_number(_options)
    "1.2.3"
  end

  def load_asc_api_key
    @events << :authenticate
  end

  def upload_to_testflight(options)
    @upload = options
    @events << :upload
  end

  def upload_to_app_store(options)
    @listing = options
    @events << :listing
  end
end

class ReleaseTest < Minitest::Test
  Build = Struct.new(:version, :processing_state)
  Draft = Struct.new(:version_string, :get_build)
  App = Struct.new(:get_edit_app_store_version)

  def setup
    @lanes = ReleaseLanes.new
  end

  def test_preflight_has_no_live_or_apple_actions
    @lanes.preflight
    assert_equal [["python3", "-B", "web/ios/bin/release_check.py"]], @lanes.events
  end

  def test_empty_wrong_or_unsafe_options_stop_before_any_side_effect
    [:beta, :release, :prod].each do |lane|
      assert_raises(ArgumentError) { @lanes.public_send(lane, {}) }
    end
    assert_raises(ArgumentError) { @lanes.release(confirm: "internal", build_number: "1") }
    [nil, "0", "01", "10000", "1.2", "1 OTHER=2"].each do |number|
      assert_raises(ArgumentError) { @lanes.beta(confirm: "internal", build_number: number) }
    end
    assert_empty @lanes.events
  end

  def test_site_and_listing_failures_block_signing_and_api_access
    @lanes.fail_command = "--require-live-site"
    assert_raises(ArgumentError) { @lanes.beta(confirm: "internal", build_number: "2") }
    assert_includes @lanes.events.fetch(0), "--require-live-site"
    @lanes.fail_command = "--listing"
    assert_raises(ArgumentError) { @lanes.prod(confirm: "listing", build_number: "2") }
    assert_includes @lanes.events.fetch(1), "--listing"
    assert_nil @lanes.archive
    refute_includes @lanes.events, :authenticate
  end

  def test_cancel_or_failed_signature_stops_before_authentication
    @lanes.stub(:triune_preflight, "https://publisher.invalid/triune") do
      assert_raises(ArgumentError) { @lanes.beta(confirm: "internal", build_number: "2") }
      @lanes.fail_command = "/usr/bin/codesign"
      ReleaseLanes::UI.stub(:confirm, true) do
        assert_raises(ArgumentError) { @lanes.beta(confirm: "internal", build_number: "2") }
      end
    end
    refute_includes @lanes.events, :authenticate
    assert_nil @lanes.upload
  end

  def test_binary_upload_rejects_an_inherited_changelog_before_export
    @lanes.lane_context[:FL_CHANGELOG] = "Other build"
    assert_raises(ArgumentError) { @lanes.beta(confirm: "internal", build_number: "2") }
    @lanes.lane_context.clear
    ENV.stub(:key?, ->(key) { key == "PILOT_CHANGELOG" }) do
      assert_raises(ArgumentError) { @lanes.release(confirm: "store", build_number: "2") }
    end
    assert_empty @lanes.events
    assert_nil @lanes.upload
  end

  def test_beta_and_store_exports_are_distinct_and_never_request_distribution
    { beta: "internal", release: "store" }.each do |lane, intent|
      lanes = ReleaseLanes.new
      lanes.stub(:triune_preflight, "https://publisher.invalid/triune") do
        ReleaseLanes::UI.stub(:confirm, true) do
          lanes.public_send(lane, confirm: intent, build_number: "42")
        end
      end
      assert_equal(lane == :beta, lanes.archive[:export_options][:testFlightInternalTestingOnly])
      assert_equal "app-store", lanes.archive[:export_method]
      assert_equal false, lanes.archive[:export_options][:manageAppVersionAndBuildNumber]
      assert_includes lanes.archive[:xcargs], "CURRENT_PROJECT_VERSION=42"
      assert_includes lanes.events.fetch(1), "--require-signature-markers"
      assert_includes lanes.events.fetch(3), "/usr/bin/codesign"
      assert_equal [:authenticate, :upload], lanes.events.last(2)
      assert_equal "export.ipa", lanes.upload[:ipa]
      assert lanes.upload[:skip_submission]
      assert lanes.upload[:skip_waiting_for_build_processing]
      refute lanes.upload.key?(:notify_external_testers)
      refute lanes.upload.key?(:changelog)
      assert_equal false, lanes.upload[:distribute_external]
      assert_equal false, lanes.upload[:submit_beta_review]
    end
  end

  def test_listing_requires_the_processed_build_on_the_editable_version
    draft = Draft.new("1.2.3", Build.new("8", "PROCESSING"))
    @lanes.stub(:triune_preflight, "https://publisher.invalid/triune") do
      ReleaseLanes::Spaceship::ConnectAPI::App.stub(:find, App.new(draft)) do
        assert_raises(ArgumentError) { @lanes.prod(confirm: "listing", build_number: "8") }
        draft.get_build.processing_state = "VALID"
        assert_raises(ArgumentError) { @lanes.prod(confirm: "listing", build_number: "9") }
        assert_nil @lanes.listing
        @lanes.prod(confirm: "listing", build_number: "8")
      end
    end
    assert @lanes.listing[:skip_binary_upload]
    assert @lanes.listing[:skip_app_version_update]
    assert_equal false, @lanes.listing[:overwrite_screenshots]
    assert_equal false, @lanes.listing[:submit_for_review]
    assert_equal false, @lanes.listing[:automatic_release]
  end
end
