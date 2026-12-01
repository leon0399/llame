FROM debian:bookworm-slim

# The image contains only the tools the test uses after it starts. The test
# binary is copied into the image, so runtime has no host bind mounts.
RUN apt-get update \
  && apt-get install --no-install-recommends --yes git util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /fixtures \
  && printf 'llame-physical-mount-fixture-v1\n' > /mount-fixture-sentinel

COPY physical-mounts /usr/local/bin/physical-mounts
RUN chmod 0755 /usr/local/bin/physical-mounts

# Keep the test binary as PID 1. The test rejects every other execution shape
# before it calls mount(8), which makes accidental host execution fail closed.
ENTRYPOINT ["/usr/local/bin/physical-mounts"]
