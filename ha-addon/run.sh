#!/usr/bin/env sh
set -eu

export DATA_DIR="${DATA_DIR:-/data}"

if [ -f /data/options.json ]; then
  eval "$(node -e '
    const fs = require("fs");
    try {
      const opts = JSON.parse(fs.readFileSync("/data/options.json", "utf8"));
      const sh = (k, v) => {
        if (v === undefined || v === null || v === "") return;
        const safe = String(v).replace(/\x27/g, "\x27\\\x27\x27");
        console.log(`export ${k}=\x27${safe}\x27`);
      };
      sh("POSE_MODEL", opts.pose_model);
      if (typeof opts.dry_run === "boolean") sh("HA_DRY_RUN", String(opts.dry_run));
      sh("HA_BASE_URL", opts.ha_url);
      sh("HA_TOKEN", opts.ha_token);
    } catch {}
  ')"
fi

exec /app/entrypoint.sh
