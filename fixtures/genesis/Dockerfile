ARG MAS_IMAGE=cospace-mas-dev:latest
FROM ${MAS_IMAGE}
COPY --chmod=0755 opencode.ts /opt/cospace-fixture/opencode
ENV PATH="/opt/cospace-fixture:${PATH}"
