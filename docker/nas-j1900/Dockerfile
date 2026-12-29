# syntax=docker/dockerfile:1.7
# Custom J1900 (x86-64-v2, NO AVX/AVX2) self-contained image for pigallery2
# - Uses Debian Trixie distro libvips42 (baseline x86-64) + explicit -march=x86-64-v2 -mno-avx -mno-avx2
# - Builds only zh + en locales for fast builds & lean image
# - Omits ffmpeg & intel-media-va-driver (photo-only library, ~400MB smaller)
# - Enforces build-time objdump AVX/AVX2 zero-instruction gate + --run-diagnostics gate

FROM node:26-trixie AS builder

ENV SHARP_FORCE_GLOBAL_LIBVIPS=1 \
    CFLAGS="-O2 -march=x86-64-v2 -mno-avx -mno-avx2" \
    CXXFLAGS="-O2 -march=x86-64-v2 -mno-avx -mno-avx2"

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 build-essential pkg-config binutils libvips-dev \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .

# Compile gulpfile.ts, Angular frontend (zh + en only), localize bundles, compile backend TS into release/, prepare trimmed release folder
RUN npx tsc \
  && npx ng build --configuration production,nas --no-progress \
  && npx gulp localize-bundles \
  && npx tsc -p tsconfig.release.json \
  && npx gulp copy-static \
  && npx gulp copy-package --skip-opt-packages=ffmpeg,ffprobe,mysql2 \
  && npx gulp create-package-lock

WORKDIR /build/release
# Reinstall production native addons compiled explicitly against Debian libvips42 with no AVX/AVX2
RUN npm ci --omit=dev --no-audit --no-fund \
  && npm install --no-save node-addon-api@8.9.2 node-gyp@13.1.0 \
  && npm rebuild --build-from-source sharp better-sqlite3 bcrypt \
  && test -f /build/release/node_modules/sharp/src/build/Release/sharp-linux-x64.node \
  && rm -rf /build/release/node_modules/@img/sharp-linux-x64 /build/release/node_modules/@img/sharp-libvips-linux-x64 \
            /build/release/node_modules/bcrypt/prebuilds/win32-* \
            /build/release/node_modules/bcrypt/prebuilds/darwin-* \
            /build/release/node_modules/bcrypt/prebuilds/linux-arm* \
            /build/release/node_modules/bcrypt/prebuilds/linux-x64/bcrypt.musl.node \
  && npm uninstall node-addon-api node-gyp \
  && npm cache clean --force \
  && mkdir -p /build/release/data/config /build/release/data/db /build/release/data/images /build/release/data/tmp

# Hard gate: scan EVERY native .node binary in release/node_modules for AVX/AVX2 instructions
RUN set -e; \
    FOUND=0; \
    COUNT=0; \
    for f in $(find /build/release/node_modules -name '*.node' -type f | sort); do \
      COUNT=$((COUNT + 1)); \
      echo "Checking native addon for AVX/AVX2: $f"; \
      HITS=$(objdump -d "$f" | grep -E '\b(vmov|vadd|vsub|vmul|vdiv|vpxor|vpand|vpor|vzeroupper|vbroadcast|vperm|vfmadd|ymm[0-9]|zmm[0-9])\b' | head -n 5 || true); \
      if [ -n "$HITS" ]; then \
        echo "ERROR: AVX/AVX2 instruction found in $f:"; \
        echo "$HITS"; \
        FOUND=1; \
      fi; \
    done; \
    test "$COUNT" -ge 3; \
    test "$FOUND" -eq 0 && echo "PASS: 0 AVX/AVX2 instructions across all $COUNT native .node addons."

FROM node:26-trixie-slim AS main
WORKDIR /app

ENV NODE_ENV=production \
    default-Database-dbFolder=/app/data/db \
    default-Media-folder=/app/data/images \
    default-Media-tempFolder=/app/data/tmp \
    default-Extensions-folder=/app/data/config/extensions \
    PI_DOCKER=true

EXPOSE 80

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates wget libvips42 \
  && apt-get clean -q -y \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /build/release /app

# Build-time diagnostics gate (validates SQLite, sharp/libvips, config, JPG/PNG/WebP/GIF/TIFF decoding)
RUN ["node", "--expose-gc", "./src/backend/index", "--run-diagnostics", "--config-path=/app/diagnostics-config.json", "--Server-Log-level=info"]

HEALTHCHECK --interval=30s --timeout=15s --retries=3 --start-period=40s \
  CMD ["sh", "-c", "wget --quiet --tries=1 --no-check-certificate --spider http://127.0.0.1:80/heartbeat || exit 1"]

ENTRYPOINT ["node", "--expose-gc", "./src/backend/index", "--config-path=/app/data/config/config.json"]
