import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;

/**
 * Runs one query through MySQL Connector/J and prints its rows tab-separated,
 * NULL as "NULL". Arguments: JDBC URL, user, SQL. The password is read from
 * PROBE_PASSWORD so it never appears in a process listing. A refused
 * connection or statement prints "ERROR <code> <message>" and exits 2.
 */
public final class JdbcProbe {
    public static void main(String[] args) {
        String password = System.getenv("PROBE_PASSWORD");
        try (Connection connection = DriverManager.getConnection(args[0], args[1], password);
             Statement statement = connection.createStatement();
             ResultSet rows = statement.executeQuery(args[2])) {
            int columns = rows.getMetaData().getColumnCount();
            while (rows.next()) {
                StringBuilder line = new StringBuilder();
                for (int column = 1; column <= columns; column++) {
                    if (column > 1) {
                        line.append('\t');
                    }
                    String value = rows.getString(column);
                    line.append(value == null ? "NULL" : value);
                }
                System.out.println(line);
            }
        } catch (SQLException error) {
            System.out.println("ERROR " + error.getErrorCode() + " " + error.getMessage());
            System.exit(2);
        }
    }
}
