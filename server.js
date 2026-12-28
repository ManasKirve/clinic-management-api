import 'dotenv/config';
import express from 'express';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import nodemailer from 'nodemailer';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const env = process.env;
if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
  throw new Error('Set JWT_SECRET to at least 32 characters');
}

const db = mysql.createPool({
  host: env.DB_HOST || '127.0.0.1',
  port: Number(env.DB_PORT || 3306),
  user: env.DB_USER || 'clinic',
  password: env.DB_PASSWORD,
  database: env.DB_NAME || 'clinic',
  dateStrings: true,
  timezone: 'Z'
});

const uploads = path.resolve(env.UPLOAD_DIR || 'uploads');
await mkdir(uploads, { recursive: true });

const mail = env.SMTP_HOST && nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: Number(env.SMTP_PORT || 587),
  secure: env.SMTP_SECURE === 'true',
  auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined
});

function notify(to, subject, appointmentId) {
  if (!mail) return;
  void mail.sendMail({
    from: env.SMTP_FROM, to, subject, text: subject + '. Appointment #' + appointmentId + '.'
  }).catch(error => console.error('Appointment email failed', appointmentId, error.code));
}

function requireThat(condition, status, message) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

function field(value, label, max) {
  requireThat(typeof value === 'string' && value.trim().length > 0 &&
    value.trim().length <= max, 400, label + ' must contain 1 to ' + max + ' characters');
  return value.trim();
}

function id(value) {
  const number = Number(value);
  requireThat((typeof value === 'number' || typeof value === 'string') &&
    /^[1-9][0-9]*$/.test(String(value)) && number <= 4294967295, 400, 'Invalid ID');
  return number;
}

function dateOnly(value) {
  requireThat(typeof value === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value), 400,
    'Use YYYY-MM-DD for dateOfBirth');
  const time = Date.parse(value + 'T00:00:00Z');
  requireThat(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value &&
    time <= Date.now(), 400, 'Invalid dateOfBirth');
  return value;
}

function appointmentDate(value) {
  requireThat(typeof value === 'string' &&
    /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value), 400,
    'Use YYYY-MM-DDTHH:mm:ssZ for date');
  const time = Date.parse(value);
  requireThat(Number.isFinite(time) && new Date(time).toISOString().replace('.000Z', 'Z') === value,
    400, 'Invalid appointment date');
  return value.slice(0, 19).replace('T', ' ');
}

async function query(sql, params = []) {
  const [result] = await db.execute(sql, params);
  return result;
}

function authenticate(req, res, next) {
  try {
    const token = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    req.user = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'A valid bearer token is required' });
  }
  next();
}

function role(expected) {
  return (req, res, next) => {
    requireThat(req.user.role === expected, 403, 'Access denied');
    next();
  };
}

const patient = role('PATIENT');
const doctor = role('DOCTOR');

async function patientAccess(user, patientId) {
  if (user.role === 'PATIENT' && user.id === patientId) return;
  if (user.role === 'DOCTOR') {
    const [allowed] = await query(
      "SELECT id FROM appointments WHERE doctor_id = ? AND patient_id = ? AND status IN ('ACCEPTED', 'COMPLETED') LIMIT 1",
      [user.id, patientId]
    );
    if (allowed) return;
  }
  requireThat(false, 403, 'Access denied');
}

const app = express();
app.use(express.json());

app.post('/auth/register', async (req, res) => {
  const { name, email, password, role: userRole, specialization } = req.body || {};
  const normalizedEmail = field(email, 'Email', 254).toLowerCase();
  requireThat(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail), 400, 'Invalid email');
  requireThat(['PATIENT', 'DOCTOR'].includes(userRole), 400, 'Role must be PATIENT or DOCTOR');
  requireThat(typeof password === 'string' && password.length >= 8 &&
    Buffer.byteLength(password) <= 72, 400, 'Password needs at least 8 characters and at most 72 bytes');
  const fullName = field(name, 'Name', 120);
  const specialty = userRole === 'DOCTOR' ? field(specialization, 'Specialization', 120) : null;
  const result = await query(
    'INSERT INTO users (name, email, password_hash, role, specialization) VALUES (?, ?, ?, ?, ?)',
    [fullName, normalizedEmail, await bcrypt.hash(password, 12), userRole, specialty]
  );
  res.status(201).json({ id: result.insertId, role: userRole });
});

app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  const [user] = await query('SELECT id, role, password_hash FROM users WHERE email = ?',
    [field(email, 'Email', 254).toLowerCase()]);
  requireThat(user && typeof password === 'string' && Buffer.byteLength(password) <= 72 &&
    await bcrypt.compare(password, user.password_hash), 401, 'Invalid credentials');
  const token = jwt.sign({ id: user.id, role: user.role }, env.JWT_SECRET, { expiresIn: '1h' });
  res.json({ token, id: user.id, role: user.role });
});

app.use(authenticate);

app.get('/doctors', async (req, res) => {
  const specialty = req.query.specialization;
  const columns = "SELECT id, name, specialization FROM users WHERE role = 'DOCTOR'";
  const doctors = specialty === undefined
    ? await query(columns + ' ORDER BY name, id')
    : await query(columns + ' AND specialization = ? ORDER BY name, id',
      [field(specialty, 'Specialization', 120)]);
  res.json(doctors);
});

const profileSql =
  "SELECT id, name, date_of_birth AS dateOfBirth, blood_group AS bloodGroup, allergies FROM users WHERE id = ? AND role = 'PATIENT'";

app.get('/patients/me', patient, async (req, res) => {
  const [profile] = await query(profileSql, [req.user.id]);
  res.json(profile);
});

app.patch('/patients/me', patient, async (req, res) => {
  const { dateOfBirth, bloodGroup, allergies } = req.body || {};
  const updates = [];
  const values = [];
  if (dateOfBirth !== undefined) {
    updates.push('date_of_birth = ?');
    values.push(dateOfBirth === null ? null : dateOnly(dateOfBirth));
  }
  if (bloodGroup !== undefined) {
    requireThat([null, 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].includes(bloodGroup),
      400, 'Invalid blood group');
    updates.push('blood_group = ?');
    values.push(bloodGroup);
  }
  if (allergies !== undefined) {
    requireThat(allergies === null || (typeof allergies === 'string' && allergies.length <= 4000),
      400, 'Allergies must be text up to 4000 characters');
    updates.push('allergies = ?');
    values.push(allergies);
  }
  requireThat(updates.length, 400, 'Provide a profile field to update');
  await query('UPDATE users SET ' + updates.join(', ') + ' WHERE id = ?', [...values, req.user.id]);
  const [profile] = await query(profileSql, [req.user.id]);
  res.json(profile);
});

app.get('/patients/:patientId', async (req, res) => {
  const patientId = id(req.params.patientId);
  await patientAccess(req.user, patientId);
  const [profile] = await query(profileSql, [patientId]);
  requireThat(profile, 404, 'Patient not found');
  res.json(profile);
});

app.post('/appointments', patient, async (req, res) => {
  const { doctorId, date, reason } = req.body || {};
  const assignedDoctorId = id(doctorId);
  const [assigned] = await query("SELECT email FROM users WHERE id = ? AND role = 'DOCTOR'",
    [assignedDoctorId]);
  requireThat(assigned, 404, 'Doctor not found');
  const result = await query(
    'INSERT INTO appointments (patient_id, doctor_id, appointment_date, reason) VALUES (?, ?, ?, ?)',
    [req.user.id, assignedDoctorId, appointmentDate(date), field(reason, 'Reason', 1000)]
  );
  notify(assigned.email, 'New appointment request', result.insertId);
  res.status(201).json({ id: result.insertId, status: 'REQUESTED' });
});

app.get('/appointments', async (req, res) => {
  const column = req.user.role === 'PATIENT' ? 'patient_id' : 'doctor_id';
  res.json(await query(
    'SELECT id, patient_id AS patientId, doctor_id AS doctorId, appointment_date AS date, reason, status ' +
    'FROM appointments WHERE ' + column + ' = ? ORDER BY appointment_date DESC, id DESC',
    [req.user.id]
  ));
});

app.patch('/appointments/:appointmentId/status', doctor, async (req, res) => {
  const appointmentId = id(req.params.appointmentId);
  const { status } = req.body || {};
  requireThat(['ACCEPTED', 'REJECTED', 'COMPLETED'].includes(status), 400, 'Invalid target status');
  const [appointment] = await query(
    'SELECT u.email FROM appointments a JOIN users u ON u.id = a.patient_id WHERE a.id = ? AND a.doctor_id = ?',
    [appointmentId, req.user.id]
  );
  requireThat(appointment, 404, 'Appointment not found');
  const completing = status === 'COMPLETED';
  const noteRequired = completing
    ? ' AND EXISTS (SELECT 1 FROM doctor_notes n WHERE n.appointment_id = appointments.id)'
    : '';
  const result = await query(
    'UPDATE appointments SET status = ? WHERE id = ? AND doctor_id = ? AND status = ?' + noteRequired,
    [status, appointmentId, req.user.id, completing ? 'ACCEPTED' : 'REQUESTED']
  );
  requireThat(result.affectedRows, 409, 'Invalid status transition or missing doctor note');
  if (!completing) notify(appointment.email, 'Appointment ' + status.toLowerCase(), appointmentId);
  res.json({ id: appointmentId, status });
});

app.post('/appointments/:appointmentId/notes', doctor, async (req, res) => {
  const appointmentId = id(req.params.appointmentId);
  const body = field(req.body?.body, 'Note', 4000);
  const result = await query(
    "INSERT INTO doctor_notes (appointment_id, body) SELECT id, ? FROM appointments WHERE id = ? AND doctor_id = ? AND status IN ('ACCEPTED', 'COMPLETED')",
    [body, appointmentId, req.user.id]
  );
  requireThat(result.affectedRows, 403, 'An accepted or completed appointment is required');
  res.status(201).json({ id: result.insertId, appointmentId, body });
});

app.get('/appointments/:appointmentId/notes', async (req, res) => {
  const appointmentId = id(req.params.appointmentId);
  const [appointment] = await query(
    "SELECT id FROM appointments WHERE id = ? AND (patient_id = ? OR (doctor_id = ? AND status IN ('ACCEPTED', 'COMPLETED')))",
    [appointmentId, req.user.id, req.user.id]
  );
  requireThat(appointment, 404, 'Appointment not found');
  res.json(await query(
    'SELECT id, appointment_id AS appointmentId, body, created_at AS createdAt FROM doctor_notes WHERE appointment_id = ? ORDER BY id',
    [appointmentId]
  ));
});

const reportTypes = {
  '.pdf': { mime: 'application/pdf', signature: Buffer.from('%PDF-') },
  '.jpg': { mime: 'image/jpeg', signature: Buffer.from('ffd8ff', 'hex') },
  '.jpeg': { mime: 'image/jpeg', signature: Buffer.from('ffd8ff', 'hex') },
  '.png': { mime: 'image/png', signature: Buffer.from('89504e470d0a1a0a', 'hex') }
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, fieldSize: 1024 }
}).single('file');

app.post('/reports', patient, upload, async (req, res) => {
  const title = field(req.body?.title, 'Title', 150);
  requireThat(req.file, 400, 'A report file is required');
  const extension = path.extname(req.file.originalname).toLowerCase();
  const type = reportTypes[extension];
  requireThat(type && req.file.buffer.subarray(0, type.signature.length).equals(type.signature),
    415, 'Upload a PDF, JPEG, or PNG');
  const storageKey = randomUUID();
  const filename = path.join(uploads, storageKey);
  await writeFile(filename, req.file.buffer, { flag: 'wx' });
  let result;
  try {
    result = await query(
      'INSERT INTO reports (patient_id, title, storage_key, extension, mime_type, size_bytes) VALUES (?, ?, ?, ?, ?, ?)',
      [req.user.id, title, storageKey, extension, type.mime, req.file.size]
    );
  } catch (error) {
    await unlink(filename).catch(cleanupError => console.error('Upload cleanup failed', cleanupError.code));
    throw error;
  }
  res.status(201).json({ id: result.insertId, title, mimeType: type.mime, sizeBytes: req.file.size });
});

function listReports(patientId) {
  return query(
    'SELECT id, title, mime_type AS mimeType, size_bytes AS sizeBytes, created_at AS createdAt FROM reports WHERE patient_id = ? ORDER BY id DESC',
    [patientId]
  );
}

app.get('/reports', patient, async (req, res) => {
  res.json(await listReports(req.user.id));
});

app.get('/patients/:patientId/reports', async (req, res) => {
  const patientId = id(req.params.patientId);
  await patientAccess(req.user, patientId);
  res.json(await listReports(patientId));
});

app.get('/reports/:reportId/download', async (req, res) => {
  const reportId = id(req.params.reportId);
  const [report] = await query('SELECT patient_id, storage_key, extension, mime_type FROM reports WHERE id = ?',
    [reportId]);
  requireThat(report, 404, 'Report not found');
  await patientAccess(req.user, report.patient_id);
  res.set('Content-Type', report.mime_type);
  res.set('X-Content-Type-Options', 'nosniff');
  res.download(path.join(uploads, report.storage_key), 'report-' + reportId + report.extension);
});

app.delete('/reports/:reportId', patient, async (req, res) => {
  const reportId = id(req.params.reportId);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[report]] = await connection.execute(
      'SELECT storage_key FROM reports WHERE id = ? AND patient_id = ? FOR UPDATE',
      [reportId, req.user.id]
    );
    requireThat(report, 404, 'Report not found');
    await connection.execute('DELETE FROM reports WHERE id = ?', [reportId]);
    await unlink(path.join(uploads, report.storage_key)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  res.status(204).end();
});

app.use((req, res) => res.status(404).json({ error: 'Route not found' }));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof multer.MulterError) {
    return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.message });
  }
  if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Email already registered' });
  if (error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error(error.code || error.name);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(Number(env.PORT || 3000), () => console.log('Clinic API listening on port ' + (env.PORT || 3000)));
