-- Inisialisasi database khusus MLflow Tracking & Model Registry pada boot perdana pgdata.
SELECT 'CREATE DATABASE mlflow'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'mlflow')\gexec
