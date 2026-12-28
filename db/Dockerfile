# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# MariaDB 11.4.14-noble multi-arch OCI index (linux/arm64/v8 + linux/amd64)
FROM mariadb:11.4@sha256:221c31c85c2243416cd7067326bc803694243bcf1d1edd3e655bee3e3124a476

# Release builds pass APT_REFRESH=<run id>, so this layer never comes from an old
# cache: Ubuntu fixes published after the base digest land in every release. The
# MariaDB apt source points at the fixed 11.4.14 directory, so the server version
# cannot change here.
# The upstream gosu (a Go binary with an old Go stdlib) is deleted and replaced by
# a setpriv shim in /usr/local/sbin, which comes first on PATH, so the
# entrypoint's `gosu mysql …` call keeps working.
ARG APT_REFRESH=unset
COPY db/gosu-setpriv.sh /usr/local/sbin/gosu
RUN set -eu ; \
    echo "apt refresh: ${APT_REFRESH}" ; \
    apt-get update ; \
    apt-get -y upgrade ; \
    rm -rf /var/lib/apt/lists/* ; \
    rm -f /usr/local/bin/gosu ; \
    chown root:root /usr/local/sbin/gosu ; \
    chmod 755 /usr/local/sbin/gosu ; \
    test "$(command -v gosu)" = /usr/local/sbin/gosu ; \
    gosu mysql true ; \
    mkdir -p /var/lib/mysql-files-disabled ; \
    chown root:root /var/lib/mysql-files-disabled ; \
    chmod 555 /var/lib/mysql-files-disabled

COPY db/conf.d/sql-scratchpad.cnf /etc/mysql/conf.d/sql-scratchpad.cnf
COPY db/init/00-admin-user.sh /docker-entrypoint-initdb.d/00-admin-user.sh
COPY db/init/10-sample-library.sh /docker-entrypoint-initdb.d/10-sample-library.sh
COPY db/init/20-sample-campus.sh /docker-entrypoint-initdb.d/20-sample-campus.sh
COPY seeds/sample-library.sql /opt/sql-scratchpad-seeds/sample-library.sql
COPY seeds/sample-campus.sql /opt/sql-scratchpad-seeds/sample-campus.sql
RUN chmod 755 /docker-entrypoint-initdb.d/00-admin-user.sh \
      /docker-entrypoint-initdb.d/10-sample-library.sh \
      /docker-entrypoint-initdb.d/20-sample-campus.sh && \
    chmod 644 /opt/sql-scratchpad-seeds/sample-library.sql \
      /opt/sql-scratchpad-seeds/sample-campus.sql

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=5 \
  CMD ["healthcheck.sh", "--connect", "--innodb_initialized"]
