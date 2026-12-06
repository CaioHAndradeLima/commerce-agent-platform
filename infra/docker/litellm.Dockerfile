# Official LiteLLM proxy image + our routing config (README §19). Provider keys come from env/Secrets Manager.
FROM ghcr.io/berriai/litellm:main-stable
COPY infra/local/litellm.config.yaml /app/config.yaml
EXPOSE 4000
CMD ["--config", "/app/config.yaml", "--port", "4000"]
