# Clinic Management API

Express API for patient profiles, appointments, medical reports, and doctor notes. Requires Node.js 20+ and MySQL 8, or Docker Compose.

## Local setup

1. Copy .env.example to .env. Set DB_PASSWORD and generate a JWT secret with the command below.

       node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"

2. From this directory, import schema.sql as a MySQL administrator.

       mysql -u root -p -e "SOURCE schema.sql"

3. In the MySQL console, create the application account. Use the password from .env.

       CREATE USER 'clinic'@'localhost' IDENTIFIED BY 'your-db-password';
       GRANT SELECT, INSERT, UPDATE, DELETE ON clinic.* TO 'clinic'@'localhost';

   If using an existing account, set DB_USER and DB_PASSWORD accordingly. For a remote database, configure the account host and DB_HOST to match your setup.

4. Install dependencies and start the API.

       npm ci
       npm start

## Docker setup

Copy .env.example to .env, set DB_PASSWORD and JWT_SECRET, then run:

    docker compose up --build -d

MySQL initializes from schema.sql on first startup. Named volumes persist the database and reports.

## API usage

The default URL is http://localhost:3000. Import [swagger.yaml](swagger.yaml) into an OpenAPI viewer or import [clinic.postman_collection.json](clinic.postman_collection.json) into Postman.

- Register a patient and doctor, then sign in to each account. Protected requests use an Authorization header with Bearer followed by the login token. In Postman, fill the patientToken and doctorToken collection variables, then set patientId, doctorId, appointmentId, and reportId from responses as needed.
- Patients request an appointment with a UTC date such as 2030-01-15T09:30:00Z. The assigned doctor accepts or rejects it. To complete an accepted appointment, the doctor first adds a note.
- Patients manage their own profile and reports. Doctors can view a patient's profile and reports when they have an accepted or completed appointment with that patient. Notes are scoped to the appointment's participants.
- Upload reports as multipart form data with title and file fields. PDF, JPEG, and PNG files up to 5 MB are accepted. Files are stored in UPLOAD_DIR and served through authenticated downloads.
- Set SMTP_HOST, SMTP_PORT, SMTP_FROM, and provider credentials in .env to enable notifications. Set SMTP_SECURE=true for implicit TLS, typically on port 465. Without SMTP_HOST, notifications are disabled. A delivery error is logged after the appointment write succeeds.
