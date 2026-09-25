"use strict";

var _express = _interopRequireDefault(require("express"));

var _bodyParser = _interopRequireDefault(require("body-parser"));

var _dotenv = _interopRequireDefault(require("dotenv"));

var _EmployeeAuthRoute = _interopRequireDefault(require("./routes/EmployeeAuth.route.js"));

var _HRAuthRoute = _interopRequireDefault(require("./routes/HRAuth.route.js"));

var _DashbaordRoute = _interopRequireDefault(require("./routes/Dashbaord.route.js"));

var _EmployeeRoute = _interopRequireDefault(require("./routes/Employee.route.js"));

var _HRRoute = _interopRequireDefault(require("./routes/HR.route.js"));

var _DepartmentRoute = _interopRequireDefault(require("./routes/Department.route.js"));

var _SalaryRoute = _interopRequireDefault(require("./routes/Salary.route.js"));

var _NoticeRoute = _interopRequireDefault(require("./routes/Notice.route.js"));

var _LeaveRoute = _interopRequireDefault(require("./routes/Leave.route.js"));

var _AttendanceRoute = _interopRequireDefault(require("./routes/Attendance.route.js"));

var _GenerateRequestRoute = _interopRequireDefault(require("./routes/GenerateRequest.route.js"));

var _DesignationRoute = _interopRequireDefault(require("./routes/Designation.route.js"));

var _SalarySetRoute = _interopRequireDefault(require("./routes/SalarySet.route.js"));

var _connectDB = require("./config/connectDB.js");

var _cookieParser = _interopRequireDefault(require("cookie-parser"));

var _cors = _interopRequireDefault(require("cors"));

var _swaggerUiExpress = _interopRequireDefault(require("swagger-ui-express"));

var _swaggerEmployee = require("./swagger-employee.js");

function _interopRequireDefault(obj) { return obj && obj.__esModule ? obj : { "default": obj }; }

_dotenv["default"].config();

var app = (0, _express["default"])();
app.use(_bodyParser["default"].json());
app.use((0, _cookieParser["default"])());
var PORT = process.env.PORT || 4000;
var allowedOrigins = [process.env.CLIENT_LOCAL_URL, process.env.CLIENT_LIVE_URL, process.env.API_LIVE_URL];
app.use((0, _cors["default"])({
  origin: function origin(_origin, callback) {
    // Allow requests with no origin (like mobile apps or curl)
    if (!_origin) return callback(null, true);

    if (allowedOrigins.includes(_origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true // allow cookies / auth headers

})); // app.options('*', cors())

app.use("/api/auth/employee", _EmployeeAuthRoute["default"]);
app.use("/api/auth/HR", _HRAuthRoute["default"]);
app.use("/api/v1/dashboard", _DashbaordRoute["default"]);
app.use("/api/v1/employee", _EmployeeRoute["default"]);
app.use("/api/v1/HR", _HRRoute["default"]);
app.use("/api/v1/department", _DepartmentRoute["default"]);
app.use("/api/v1/salary", _SalaryRoute["default"]);
app.use("/api/v1/salary-set", _SalarySetRoute["default"]);
app.use("/api/v1/notice", _NoticeRoute["default"]);
app.use("/api/v1/leave", _LeaveRoute["default"]);
app.use("/api/v1/attendance", _AttendanceRoute["default"]);
app.use("/api/v1/generate-request", _GenerateRequestRoute["default"]);
app.use("/api/v1/designation", _DesignationRoute["default"]); // Employee Swagger docs

app.use('/api-docs/employee', _swaggerUiExpress["default"].serve, _swaggerUiExpress["default"].setup(_swaggerEmployee.employeeSwaggerSpec));
app.get("/", function (req, res) {
  res.send("✅ DigitalBrandAI HRMS API is LIVE!");
});
app.listen(PORT, function _callee() {
  return regeneratorRuntime.async(function _callee$(_context) {
    while (1) {
      switch (_context.prev = _context.next) {
        case 0:
          _context.next = 2;
          return regeneratorRuntime.awrap((0, _connectDB.ConnectDB)());

        case 2:
          console.log("Server running on ".concat(PORT));

        case 3:
        case "end":
          return _context.stop();
      }
    }
  });
});