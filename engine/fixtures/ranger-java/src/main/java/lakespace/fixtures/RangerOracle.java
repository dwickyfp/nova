package lakespace.fixtures;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.File;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.apache.ranger.authorization.hadoop.config.RangerPluginConfig;
import org.apache.ranger.plugin.model.RangerPolicy;
import org.apache.ranger.plugin.model.RangerRole;
import org.apache.ranger.plugin.model.RangerServiceDef;
import org.apache.ranger.plugin.policyengine.RangerAccessRequestImpl;
import org.apache.ranger.plugin.policyengine.RangerAccessResourceImpl;
import org.apache.ranger.plugin.policyengine.RangerAccessResult;
import org.apache.ranger.plugin.service.RangerBasePlugin;
import org.apache.ranger.plugin.util.RangerRoles;
import org.apache.ranger.plugin.util.ServicePolicies;

/**
 * Ranger's decisions for the policy equivalence check (ADR-003 D1.7), from
 * Ranger's own policy engine in this process: no Ranger admin, no StarRocks.
 *
 * <p>Usage: {@code RangerOracle SERVICEDEF INPUT OUTPUT}. SERVICEDEF is the
 * pinned StarRocks service definition. INPUT is {@code {"corpora": [{"name",
 * "service", "roles", "policies", "cases"}]}}, where roles and policies are a
 * LakeSpace Ranger snapshot's and each case is {@code {"id", "user", "role",
 * "catalog", "database", "table", "columns": [{"name", "type"}]}}. OUTPUT
 * gets one JSON line per case: {@code table} (SELECT on the table allowed),
 * {@code columns} (SELECT on each column allowed), {@code row_filter} (the
 * filter text or null) and {@code masks} (per masked column, the mask type
 * and the expression the FE parses).
 *
 * <p>Each request is the one the patched FE builds in {@code active_role}
 * mode (patches/starrocks/4.1.4-ranger-active-role.patch): the user, no
 * groups, exactly the active role, access type {@code select}, and the
 * resource catalog, database, table and, for columns and masks, column.
 * The mask expression is derived as the FE's
 * {@code RangerAccessController.getColumnMaskingExpression} does it.
 */
public final class RangerOracle {
    private static final ObjectMapper JSON = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);

    private RangerOracle() {}

    public static void main(String[] args) throws Exception {
        if (args.length != 3) {
            System.err.println("usage: RangerOracle SERVICEDEF INPUT OUTPUT");
            System.exit(2);
        }
        RangerServiceDef serviceDef = JSON.readValue(new File(args[0]), RangerServiceDef.class);
        correctMaskTransformers(serviceDef);
        JsonNode input = JSON.readTree(new File(args[1]));
        try (PrintStream out = new PrintStream(new File(args[2]), StandardCharsets.UTF_8)) {
            for (JsonNode corpus : input.get("corpora")) {
                evaluate(serviceDef, corpus, out);
            }
        }
    }

    /** As docker/ranger/bootstrap.py does before it loads the definition. */
    static void correctMaskTransformers(RangerServiceDef serviceDef) {
        if (serviceDef.getDataMaskDef() == null) {
            return;
        }
        for (RangerServiceDef.RangerDataMaskTypeDef type : serviceDef.getDataMaskDef().getMaskTypes()) {
            if (type.getTransformer() != null) {
                type.setTransformer(type.getTransformer().replace("{COL}", "{col}"));
            }
        }
    }

    static RangerBasePlugin plugin(RangerServiceDef serviceDef, JsonNode corpus) throws Exception {
        String service = corpus.get("service").asText();
        RangerPluginConfig config = new RangerPluginConfig(
                serviceDef.getName(), service, serviceDef.getName(), null, null, null);
        RangerBasePlugin plugin = new RangerBasePlugin(config);
        // Not init(): nothing is fetched or refreshed. Roles, then policies.
        RangerRoles roles = new RangerRoles();
        roles.setServiceName(service);
        roles.setRoleVersion(1L);
        Set<RangerRole> rangerRoles = new HashSet<>();
        for (JsonNode role : corpus.get("roles")) {
            rangerRoles.add(JSON.treeToValue(role, RangerRole.class));
        }
        roles.setRangerRoles(rangerRoles);
        plugin.setRoles(roles);
        List<RangerPolicy> policies = new ArrayList<>();
        for (JsonNode policy : corpus.get("policies")) {
            policies.add(JSON.treeToValue(policy, RangerPolicy.class));
        }
        ServicePolicies servicePolicies = new ServicePolicies();
        servicePolicies.setServiceName(service);
        servicePolicies.setServiceDef(serviceDef);
        servicePolicies.setPolicies(policies);
        servicePolicies.setPolicyVersion(1L);
        plugin.setPolicies(servicePolicies);
        plugin.setResultProcessor(null);
        return plugin;
    }

    static void evaluate(RangerServiceDef serviceDef, JsonNode corpus, PrintStream out) throws Exception {
        RangerBasePlugin plugin = plugin(serviceDef, corpus);
        for (JsonNode c : corpus.get("cases")) {
            String user = c.get("user").asText();
            String role = c.get("role").asText();
            String catalog = c.get("catalog").asText();
            String database = c.get("database").asText();
            String table = c.get("table").asText();
            ObjectNode line = JSON.createObjectNode();
            line.put("corpus", corpus.get("name").asText());
            line.put("id", c.get("id").asText());
            ObjectNode policyIds = line.putObject("policy_ids");
            ObjectNode columnIds = policyIds.putObject("columns");
            ObjectNode maskIds = policyIds.putObject("masks");
            RangerAccessResult access = plugin.isAccessAllowed(request(user, role,
                    resource(catalog, database, table, null)), null);
            line.put("table", access != null && access.getIsAllowed());
            recordPolicy(policyIds, "table", access);
            ObjectNode columns = line.putObject("columns");
            ObjectNode masks = line.putObject("masks");
            for (JsonNode column : c.get("columns")) {
                String name = column.get("name").asText();
                RangerAccessResult columnAccess = plugin.isAccessAllowed(request(user, role,
                        resource(catalog, database, table, name)), null);
                columns.put(name, columnAccess != null && columnAccess.getIsAllowed());
                recordPolicy(columnIds, name, columnAccess);
                RangerAccessResult mask = plugin.evalDataMaskPolicies(
                        request(user, role, resource(catalog, database, table, name)), null);
                if (mask != null && mask.isMaskEnabled()) {
                    recordPolicy(maskIds, name, mask);
                    ObjectNode found = masks.putObject(name);
                    found.put("type", mask.getMaskType());
                    found.put("expr", maskExpression(mask, name, column.get("type").asText()));
                }
            }
            RangerAccessResult rows = plugin.evalRowFilterPolicies(
                    request(user, role, resource(catalog, database, table, null)), null);
            recordPolicy(policyIds, "row_filter", rows);
            if (rows != null && rows.isRowFilterEnabled()) {
                line.put("row_filter", rows.getFilterExpr());
            } else {
                line.putNull("row_filter");
            }
            out.println(JSON.writeValueAsString(line));
        }
    }

    static void recordPolicy(ObjectNode ids, String key, RangerAccessResult result) {
        if (result != null && result.getPolicyId() >= 0) {
            ids.put(key, result.getPolicyId());
        } else {
            ids.putNull(key);
        }
    }

    /** The FE's transformer text, before it parses it. */
    static String maskExpression(RangerAccessResult result, String column, String type) {
        String maskType = result.getMaskType();
        String transformer = result.getMaskTypeDef() == null ? null : result.getMaskTypeDef().getTransformer();
        if (RangerPolicy.MASK_TYPE_NULL.equalsIgnoreCase(maskType)) {
            transformer = "NULL";
        } else if (RangerPolicy.MASK_TYPE_CUSTOM.equalsIgnoreCase(maskType)) {
            transformer = result.getMaskedValue() == null ? "NULL" : result.getMaskedValue();
        }
        if (transformer != null && !transformer.isEmpty()) {
            transformer = transformer.replace("{col}", column).replace("{type}", type);
        }
        return transformer;
    }

    static RangerAccessResourceImpl resource(String catalog, String database, String table, String column) {
        RangerAccessResourceImpl resource = new RangerAccessResourceImpl();
        resource.setValue("catalog", catalog);
        resource.setValue("database", database);
        resource.setValue("table", table);
        if (column != null) {
            resource.setValue("column", column);
        }
        return resource;
    }

    /** The patched FE's request in active_role mode. */
    static RangerAccessRequestImpl request(String user, String role, RangerAccessResourceImpl resource) {
        RangerAccessRequestImpl request = new RangerAccessRequestImpl();
        request.setUser(user);
        request.setUserGroups(Set.of());
        request.setUserRoles(Set.of(role));
        request.setAccessType("select");
        request.setResource(resource);
        request.setClientIPAddress("%");
        request.setClientType("starrocks");
        request.setClusterName("starrocks");
        request.setAccessTime(new Date());
        return request;
    }
}
