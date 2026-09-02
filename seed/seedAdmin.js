import { Admin } from "../models/Admin.model.js"
import bcrypt from 'bcrypt'
import { ConnectDB } from "../config/connectDB.js"
import dotenv from 'dotenv'

dotenv.config()

const seedAdmin = async () => {
    try {
        await ConnectDB()
        
        // Check if admin already exists
        const existingAdmin = await Admin.findOne({ email: process.env.ADMIN_EMAIL })
        
        if (existingAdmin) {
            // console.log("Admin user already exists!")
            process.exit(0)
        }
        
        // Create default admin
        const hashedPassword = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10)
        
        const admin = await Admin.create({
            firstname: "Admin",
            lastname: "User",
            email: process.env.ADMIN_EMAIL,
            password: hashedPassword,
            contactnumber: "1234567890",
            role: "Admin",
            isverified: true
        })
        
        // console.log("Admin user created successfully!")
        // console.log(`Email: ${process.env.ADMIN_EMAIL}`)
        // console.log(`Password: ${process.env.ADMIN_PASSWORD}`)
        // console.log("Please change the password after first login!")
        
        process.exit(0)
    } catch (error) {
        // console.error("Error seeding admin:", error)
        process.exit(1)
    }
}

seedAdmin()

