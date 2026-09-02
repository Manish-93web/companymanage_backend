import nodemailer from 'nodemailer';
import dotenv from 'dotenv';

dotenv.config();

export const transorter = nodemailer.createTransport({
    host: process.env.BREVO_HOST || "smtp-relay.brevo.com",
    port: process.env.BREVO_PORT || 587,
    secure: false, // true for 465, false for other ports
    auth: {
        user: process.env.BREVO_USER,
        pass: process.env.BREVO_PASS,
    },
});

export const sender = {
    email: process.env.SENDER_EMAIL || "no-reply@sainttechnologies.com", // Adjust default sender as needed
    name: process.env.SENDER_NAME || "SAINT TECHNOLOGIES",
};
