# Modified for Triune.
"""Install descriptors in the cached registry for isolated dispatcher tests."""

from triune import git_providers
from triune.git_providers import GitProvider


def register_provider(descriptor: GitProvider) -> None:
    git_providers._providers = (*git_providers.providers(), descriptor)
