"""Per-path whole-chat composition uses persisted evidence only."""

import pytest

from omnigent.server.agent_chat_diff import RecordedChatFile


def _patch(old: str, new: str, hunk: str, *, before="a/file", after="b/file"):
    return f"diff --git a/file b/file\nindex {old}..{new}\n--- {before}\n+++ {after}\n{hunk}"


def _result(*patches: str):
    file = RecordedChatFile()
    for patch in patches:
        file.append(patch)
    return file.result("file")


def test_historical_patch_does_not_claim_full_images():
    patch = _patch("1" * 40, "2" * 40, "@@ -1 +1 @@\n-old\n+new\n")
    result = _result(patch)
    assert result["patch"] == patch
    assert result["status"] == "modified"
    assert not result["before_known"] and not result["after_known"]
    assert "before" not in result and "after" not in result


def test_creation_then_modification_reconstructs_images():
    first = _patch("0000000", "1" * 40, "@@ -0,0 +1,2 @@\n+one\n+two\n", before="/dev/null")
    second = _patch("1" * 40, "2" * 40, "@@ -2 +2 @@\n-two\n+three\n")
    result = _result(first, second)
    assert result["status"] == "created"
    assert result["before_known"] and result["before"] is None
    assert result["after_known"] and result["after"] == "one\nthree\n"
    assert "+one\n+three\n" in result["patch"]


def test_modification_then_deletion_reconstructs_before():
    first = _patch("1" * 40, "2" * 40, "@@ -2 +2 @@\n-two\n+three\n")
    second = _patch("2" * 40, "0000000", "@@ -1,2 +0,0 @@\n-one\n-three\n", after="/dev/null")
    result = _result(first, second)
    assert result["status"] == "deleted"
    assert result["before_known"] and result["before"] == "one\ntwo\n"
    assert result["after_known"] and result["after"] is None


def test_sparse_composition_tracks_shifted_lines():
    first = _patch("1" * 40, "2" * 40, "@@ -3,0 +4 @@\n+insert\n")
    second = _patch("2" * 40, "3" * 40, "@@ -8 +8 @@\n-old\n+new\n")
    result = _result(first, second)
    assert not result["before_known"] and not result["after_known"]
    assert "@@ -3,0 +4 @@" in result["patch"]
    assert "@@ -7 +8 @@" in result["patch"]
    assert "\0" not in result["patch"]


def test_proven_hash_revert():
    first = _patch("1" * 40, "2" * 40, "@@ -2 +2 @@\n-old\n+new\n")
    second = _patch("2" * 40, "1" * 40, "@@ -2 +2 @@\n-new\n+old\n")
    assert _result(first, second) is None


def test_creation_then_deletion_reverts_to_absence():
    first = _patch("0000000", "1" * 40, "@@ -0,0 +1 @@\n+old\n", before="/dev/null")
    second = _patch("1" * 40, "0000000", "@@ -1 +0,0 @@\n-old\n", after="/dev/null")
    assert _result(first, second) is None


def test_deletion_then_recreation_is_modification():
    first = _patch("1" * 40, "0000000", "@@ -1 +0,0 @@\n-old\n", after="/dev/null")
    second = _patch("0000000", "2" * 40, "@@ -0,0 +1 @@\n+new\n", before="/dev/null")
    result = _result(first, second)
    assert result["status"] == "modified"
    assert result["before"] == "old\n" and result["after"] == "new\n"
    assert "-old\n+new\n" in result["patch"]


@pytest.mark.parametrize("next_hash", ["3" * 40, ""])
def test_discontinuous_partial_patches_do_not_fake_aggregate(next_hash):
    first = _patch("1" * 40, "2" * 40, "@@ -2 +2 @@\n-old\n+new\n")
    second = _patch(next_hash, "1" * 40, "@@ -2 +2 @@\n-new\n+old\n")
    result = _result(first, second)
    assert result["coverage"] == "partial" and "patch" not in result
    assert "continuity" in result["warning"]


def test_change_conflicts_with_captured_image():
    first = _patch("0000000", "1" * 40, "@@ -0,0 +1 @@\n+one\n", before="/dev/null")
    second = _patch("1" * 40, "2" * 40, "@@ -1 +1 @@\n-external\n+new\n")
    result = _result(first, second)
    assert result["before_known"] and not result["after_known"]
    assert "patch" not in result


def test_no_final_newline_is_preserved():
    patch = _patch(
        "0000000",
        "1" * 40,
        "@@ -0,0 +1 @@\n+one\n\\ No newline at end of file\n",
        before="/dev/null",
    )
    assert _result(patch)["after"] == "one"


def test_malformed_patch_and_size_limit_are_non_renderable():
    assert "patch" not in _result("@@ -1 +1 @@\n-old\n")
    file = RecordedChatFile()
    file.append("x" * (5 * 1024 * 1024))
    assert file.retained_bytes == 0
    result = file.result("file")
    assert result["coverage"] == "partial"
    assert "limit" in result["warning"]
    assert not result["before_known"] and not result["after_known"]
    assert "status" not in result and "patch" not in result


@pytest.mark.parametrize("next_id", ["abcdef0", "abcdef0" + "1" * 33, "abcdef0" + "2" * 33])
def test_ambiguous_blob_prefix_never_proves_partial_continuity(next_id):
    first = _patch("1234567", "abcdef0", "@@ -2 +2 @@\n-old\n+new\n")
    second = _patch(next_id, "1234567", "@@ -2 +2 @@\n-new\n+old\n")
    result = _result(first, second)
    assert result["coverage"] == "partial"
    assert "patch" not in result
    assert not result["before_known"] and not result["after_known"]


def test_equal_short_ids_do_not_prove_untouched_regions_after_creation():
    first = _patch("0000000", "abcdef0", "@@ -0,0 +1,2 @@\n+one\n+two\n", before="/dev/null")
    second = _patch("abcdef0", "1234567", "@@ -2 +2 @@\n-two\n+three\n")
    result = _result(first, second)
    assert result["before_known"] and result["before"] is None
    assert not result["after_known"] and "after" not in result
    assert "patch" not in result


def test_complete_add_delete_images_can_prove_absence_revert_without_full_ids():
    first = _patch("0000000", "abcdef0", "@@ -0,0 +1 @@\n+old\n", before="/dev/null")
    second = _patch("abcdef0", "0000000", "@@ -1 +0,0 @@\n-old\n", after="/dev/null")
    assert _result(first, second) is None


def test_discontinuity_preserves_independently_captured_complete_endpoints():
    first = _patch("1234567", "0000000", "@@ -1 +0,0 @@\n-old\n", after="/dev/null")
    middle = _patch("abcdef0", "abcdef1", "@@ -1 +1 @@\n-a\n+b\n")
    last = _patch("0000000", "abcdef2", "@@ -0,0 +1 @@\n+new\n", before="/dev/null")
    result = _result(first, middle, last)
    assert result["coverage"] == "partial"
    assert result["before"] == "old\n" and result["after"] == "new\n"
    assert result["before_known"] and result["after_known"]
    assert "patch" not in result


def test_many_edits_roll_forward_then_limit_discards_stale_endpoint():
    file = RecordedChatFile()
    # A large complete image followed by small edits must not allocate one
    # retained image per turn.
    content = ["unchanged\n"] * 18_000
    file.append(
        _patch(
            "0000000",
            f"{1:040x}",
            "@@ -0,0 +1,18001 @@\n+0\n" + "".join("+" + line for line in content),
            before="/dev/null",
        )
    )
    for i in range(1, 64):
        file.append(_patch(f"{i:040x}", f"{i + 1:040x}", f"@@ -1 +1 @@\n-{i - 1}\n+{i}\n"))
    result = file.result("file")
    assert result["after"] == "63\n" + "".join(content)
    assert result["before"] is None
    assert file.retained_bytes > 0
    file.append(_patch(f"{64:040x}", "0000000", "@@ -1 +0,0 @@\n-63\n", after="/dev/null"))
    result = file.result("file")
    assert "limit" in result["warning"]
    assert not result["before_known"] and not result["after_known"]
    assert "status" not in result and "patch" not in result
    assert file.retained_bytes == 0


def test_line_limit_is_explicit():
    result = _result(_patch("1234567", "2345678", "@@ -20001 +20001 @@\n-a\n+b\n"))
    assert "limit" in result["warning"]
    assert "patch" not in result and not result["before_known"] and not result["after_known"]


def test_zero_prefix_without_absent_header_is_not_proof_of_absence():
    patch = _patch("0000000", "1234567", "@@ -1 +1 @@\n-old\n+new\n")
    result = _result(patch)
    assert result["status"] == "modified"
    assert not result["before_known"] and not result["after_known"]
    assert result["patch"] == patch
