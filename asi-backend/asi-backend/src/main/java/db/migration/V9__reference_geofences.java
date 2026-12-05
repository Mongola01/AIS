package db.migration;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;

/**
 * Adds the 'reference' geofence type: administrative or informational boundaries (for example Malawi districts)
 * shown on maps for context. Reference zones are never authoritative and are never used to authorise or restrict
 * a mission; a database constraint enforces that.
 *
 * Written in Java because the original fence_type CHECK was declared inline, so its name differs between
 * PostgreSQL ("geofences_fence_type_check") and H2 (generated); it is looked up rather than assumed.
 */
public class V9__reference_geofences extends BaseJavaMigration {
	@Override
	public void migrate(Context context) throws Exception {
		Connection connection = context.getConnection();
		List<String> existing = new ArrayList<>();
		try (PreparedStatement query = connection.prepareStatement("""
			SELECT tc.constraint_name, cc.check_clause
			FROM information_schema.table_constraints tc
			JOIN information_schema.check_constraints cc
			  ON cc.constraint_name = tc.constraint_name AND cc.constraint_schema = tc.constraint_schema
			WHERE LOWER(tc.table_name) = 'geofences' AND tc.constraint_type = 'CHECK'""");
			ResultSet rows = query.executeQuery()) {
			while (rows.next()) {
				String clause = rows.getString(2) == null ? "" : rows.getString(2).toLowerCase(Locale.ROOT);
				if (clause.contains("fence_type") && clause.contains("authorized") && !clause.contains("is not null")) existing.add(rows.getString(1));
			}
		}
		if (existing.size() != 1) throw new IllegalStateException("Expected one fence_type CHECK constraint on geofences, found " + existing.size() + ".");
		try (Statement ddl = connection.createStatement()) {
			ddl.execute("ALTER TABLE geofences DROP CONSTRAINT \"" + existing.getFirst().replace("\"", "") + "\"");
			ddl.execute("ALTER TABLE geofences ADD CONSTRAINT geofences_fence_type_ck CHECK (fence_type IN ('authorized', 'restricted', 'reference'))");
			ddl.execute("ALTER TABLE geofences ADD CONSTRAINT geofences_reference_not_authoritative_ck CHECK (fence_type <> 'reference' OR authoritative = FALSE)");
		}
	}
}
