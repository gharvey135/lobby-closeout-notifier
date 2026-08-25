FROM python:3.12-slim
WORKDIR /app
COPY notify_service.py table_mapping.json ./
ENV PORT=8080 PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python3", "notify_service.py"]
