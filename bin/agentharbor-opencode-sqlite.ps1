$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

public static class AgentHarborOpenCodeSqlite
{
    private const string Library = "winsqlite3.dll";
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr vfs);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_close(IntPtr db);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_busy_timeout(IntPtr db, int milliseconds);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_errmsg(IntPtr db);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int bytes, out IntPtr stmt, IntPtr tail);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_stmt_readonly(IntPtr stmt);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_bind_parameter_count(IntPtr stmt);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_bind_null(IntPtr stmt, int index);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_bind_int64(IntPtr stmt, int index, long value);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_bind_text(IntPtr stmt, int index, byte[] value, int bytes, IntPtr destructor);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_step(IntPtr stmt);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_finalize(IntPtr stmt);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_count(IntPtr stmt);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_column_name(IntPtr stmt, int column);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_type(IntPtr stmt, int column);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern long sqlite3_column_int64(IntPtr stmt, int column);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern double sqlite3_column_double(IntPtr stmt, int column);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern IntPtr sqlite3_column_text(IntPtr stmt, int column);
    [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_bytes(IntPtr stmt, int column);

    private static byte[] CString(string value)
    {
        return Encoding.UTF8.GetBytes(value + "\0");
    }

    private static Dictionary<string, object> Failure(int code, string message)
    {
        return new Dictionary<string, object> { { "code", code }, { "message", message } };
    }

    private static Dictionary<string, object> Failure(IntPtr db, int code)
    {
        // Error classification uses SQLite's primary code and ASCII schema-error prefixes.
        return Failure(code & 255, db == IntPtr.Zero ? null : Marshal.PtrToStringAnsi(sqlite3_errmsg(db)));
    }

    public static Dictionary<string, object> Read(string path, string sql, object[] parameters, int timeout)
    {
        try {
            if ((File.GetAttributes(path) & FileAttributes.Directory) != 0) return Failure(1001, null);
        } catch (FileNotFoundException) {
            return Failure(1001, null);
        } catch (DirectoryNotFoundException) {
            return Failure(1001, null);
        }
        IntPtr db = IntPtr.Zero;
        IntPtr stmt = IntPtr.Zero;
        try {
            // SQLITE_OPEN_READONLY on the host that owns the WAL, with no URI or CREATE flag.
            int rc = sqlite3_open_v2(CString(path), out db, 1, IntPtr.Zero);
            if (rc != 0) return Failure(db, rc);
            rc = sqlite3_busy_timeout(db, timeout);
            if (rc != 0) return Failure(db, rc);
            rc = sqlite3_prepare_v2(db, CString(sql), -1, out stmt, IntPtr.Zero);
            if (rc != 0) return Failure(db, rc);
            if (stmt == IntPtr.Zero || sqlite3_stmt_readonly(stmt) == 0 ||
                sqlite3_bind_parameter_count(stmt) != parameters.Length) return Failure(1002, null);
            for (int i = 0; i < parameters.Length; i++) {
                object value = parameters[i];
                if (value is string) {
                    byte[] text = CString((string)value);
                    rc = sqlite3_bind_text(stmt, i + 1, text, text.Length - 1, new IntPtr(-1));
                } else {
                    rc = value == null ? sqlite3_bind_null(stmt, i + 1) : sqlite3_bind_int64(stmt, i + 1, Convert.ToInt64(value));
                }
                if (rc != 0) return Failure(db, rc);
            }

            var columns = new string[sqlite3_column_count(stmt)];
            for (int i = 0; i < columns.Length; i++) columns[i] = Marshal.PtrToStringAnsi(sqlite3_column_name(stmt, i));
            var rows = new List<Dictionary<string, object>>();
            long bytes = 0;
            while ((rc = sqlite3_step(stmt)) == 100) { // SQLITE_ROW
                var row = new Dictionary<string, object>();
                for (int i = 0; i < columns.Length; i++) {
                    switch (sqlite3_column_type(stmt, i)) {
                        case 1: row[columns[i]] = sqlite3_column_int64(stmt, i); break;
                        case 2: row[columns[i]] = sqlite3_column_double(stmt, i); break;
                        case 3:
                            IntPtr text = sqlite3_column_text(stmt, i);
                            int length = sqlite3_column_bytes(stmt, i);
                            bytes += length;
                            if (bytes > 16 * 1024 * 1024) return Failure(1003, null);
                            byte[] utf8 = new byte[length];
                            Marshal.Copy(text, utf8, 0, length);
                            row[columns[i]] = Encoding.UTF8.GetString(utf8);
                            break;
                        case 5: row[columns[i]] = null; break;
                        default: return Failure(1002, null);
                    }
                }
                rows.Add(row);
            }
            return rc == 101 // SQLITE_DONE
                ? new Dictionary<string, object> { { "rows", rows } }
                : Failure(db, rc);
        } finally {
            if (stmt != IntPtr.Zero) sqlite3_finalize(stmt);
            if (db != IntPtr.Zero) sqlite3_close(db);
        }
    }
}
'@
$result = [AgentHarborOpenCodeSqlite]::Read($request.database, $request.sql, [object[]]$request.params, $request.timeout)
ConvertTo-Json -InputObject $result -Compress -Depth 5
