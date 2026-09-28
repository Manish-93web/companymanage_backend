import mongoose from "mongoose";
import dns from "dns";

// `mongodb+srv://` needs a DNS SRV lookup before it can even open a socket. Node's
// bundled resolver (c-ares) sometimes can't reach the OS's configured DNS server for
// that lookup — even when the OS's own resolver (nslookup, browsers, etc.) has no
// trouble with it — a known issue on Windows with certain VPN/network-adapter setups,
// and the exact cause of a `querySrv ECONNREFUSED _mongodb._tcp.<cluster>` failure.
// Pointing Node's resolver at a public DNS server sidesteps it; this only affects this
// process's own DNS resolution, not the OS's.
dns.setServers(["8.8.8.8", "8.8.4.4", "1.1.1.1"]);

export const ConnectDB = async () => {
  try {
    const connection = await mongoose.connect(process.env.MONGODB_URI, {
      maxPoolSize: 100,               // Max concurrent MongoDB connections (up from default 5)
      minPoolSize: 10,                // Keep 10 warm connections ready at all times
      serverSelectionTimeoutMS: 5000, // Fail fast if MongoDB is unreachable (5s)
      connectTimeoutMS: 20000,        // Max time to establish initial connection (20s)
      socketTimeoutMS: 60000,         // Max time to wait for a response (60s)
    });

    // Extract connection details
    const { host, name } = connection.connection;

    // Check if it’s a local or live (remote) connection
    const isLocal =
      process.env.MONGODB_URI?.includes("localhost") ||
      process.env.MONGODB_URI?.includes("127.0.0.1") ||
      process.env.MONGODB_URI?.includes("0.0.0.0") ||
      process.env.MONGODB_URI?.includes("::1");

    // Log styled success message
    console.log("--------------------------------------------------");
    console.log("✅ MongoDB Connected Successfully!");
    const isLocalMsg = isLocal ? "LOCAL" : "LIVE";
    console.log(`🌐 Environment : ${isLocalMsg}`);
    console.log(`🏠 Host         : ${host}`);
    console.log(`📦 Database     : ${name}`);
    console.log("--------------------------------------------------");

  } catch (error) {
    console.error("❌ Error connecting to MongoDB:", error.message);
    process.exit(1);
  }
};
