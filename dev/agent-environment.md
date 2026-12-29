# Package installation for development agents
<!-- Modified for Triune. -->

Use the registries configured for the current host or CI job.
A remote server may restrict public npm and PyPI access or delay new package versions.

- Check the project setup and the host’s registry policy before installing dependencies.
- If a mirror is required, use the approved registry for this invocation without changing global settings.
- Keep private URLs and credentials out of tracked files, logs and lockfiles.
- Report unavailable dependencies or blocked registries and the affected checks.
  Respect network restrictions and package age limits.
