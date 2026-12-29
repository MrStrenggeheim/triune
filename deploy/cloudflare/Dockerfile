# Modified for Triune.
# Triune server on Cloudflare Containers, backed by D1 (database) and R2
# (artifact store via Triune's native S3 backend). Adds the Cloudflare D1
# SQLAlchemy dialect, a behavior shim and boto3 for the S3/R2 artifact store.
#
# No FUSE mount: the server writes artifacts straight to R2 over the S3 API,
# selected with ``TRIUNE_ARTIFACT_URI=s3://<bucket>`` (set by the Worker).
#
# Supply a Python 3.12 Triune server image with S3 support (see README.md).
ARG TRIUNE_IMAGE
FROM ${TRIUNE_IMAGE}

ARG SITE=/opt/venv/lib/python3.12/site-packages
USER root

# Cloudflare D1 SQLAlchemy dialect + boto3 (for the S3/R2 artifact store).
RUN /opt/venv/bin/pip install --no-cache-dir \
        "sqlalchemy-cloudflare-d1==0.3.10" "boto3>=1.30,<2"

# Shim: re-register the D1 dialect as a proper SQLite subclass (auto-loaded).
COPY sitecustomize.py ${SITE}/sitecustomize.py
RUN /opt/venv/bin/python -c "\
import sitecustomize; \
from sqlalchemy import create_engine; \
from sqlalchemy.dialects.sqlite.base import SQLiteDialect; \
from alembic.ddl.impl import _impls; \
e = create_engine('cloudflare_d1://a:b@c'); \
assert isinstance(e.dialect, SQLiteDialect); \
assert 'cloudflare_d1' in _impls; \
print('D1 dialect + shim OK')"
