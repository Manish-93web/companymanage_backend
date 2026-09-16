import mongoose from "mongoose";

// This Windows dev machine has documented history of transient local-network flakiness
// (see the DNS-resolver workaround in index.js, right before ConnectDB() is called) —
// Wi-Fi drops, VPN/antivirus interference, brief ISP hiccups. A `secureConnect` timeout
// straight after a healthy connection means the TLS handshake itself stalled, not that
// the driver did anything wrong; retrying and reconnecting automatically (which the
// driver already does) is the correct response, not a code fix for "the network blipped."
// What WAS a real gap: every in-flight query during that window logged its own raw stack
// trace independently (one per concurrent controller/cron job), and a low
// serverSelectionTimeoutMS (5s) meant those queries gave up and surfaced errors almost
// immediately even though the underlying reconnect (bounded by connectTimeoutMS, 20s)
// was already in progress and would have succeeded shortly after. Fixed below:
//   - serverSelectionTimeoutMS raised to 15s so a short blip resolves quietly instead of
//     every concurrent request failing within the first 5 seconds of it.
//   - family: 4 forces IPv4 explicitly rather than relying on Node's default dual-stack
//     resolution order — a known cause of exactly this "hangs to the timeout" signature
//     on Windows when a network path only half-supports IPv6. Atlas's shard hosts don't
//     currently publish an AAAA record, so this is inert today and free insurance against
//     a whole class of future intermittent failures if that ever changes.
//   - connection-level event listeners give ONE clear, correlated log line for a
//     disconnect/reconnect cycle, instead of a dozen independent stack traces from every
//     controller/cron job that happened to be querying at that moment.
export const ConnectDB = async () => {
  try {
    const connection = await mongoose.connect(process.env.MONGODB_URI, {
      maxPoolSize: 100,                // Max concurrent MongoDB connections (up from default 5)
      minPoolSize: 10,                 // Keep 10 warm connections ready at all times
      serverSelectionTimeoutMS: 15000, // Tolerate a brief network blip before giving up (15s)
      connectTimeoutMS: 20000,         // Max time to establish initial connection (20s)
      socketTimeoutMS: 60000,          // Max time to wait for a response (60s)
      family: 4,                       // Force IPv4 — avoids a known class of Windows IPv6-fallback hangs
    });

    const { host, name } = connection.connection;

    connection.connection.on("error", (err) => {
      console.error("⚠️  MongoDB connection error (driver will auto-reconnect):", err.message);
    });
    connection.connection.on("disconnected", () => {
      console.warn("⚠️  MongoDB disconnected — reconnecting automatically...");
    });
    connection.connection.on("reconnected", () => {
      console.log("✅ MongoDB reconnected.");
    });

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
