package dev.dynamicx.rehearsal;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Base64;
import java.util.function.BiFunction;

/** Read-only commands run synchronously on the dedicated server thread, not on a network worker. */
final class Observer {
    static final String MOD_ID = "dynamicx_rehearsal";
    private final String loader, loaderVersion, session;
    private final ProcessHandle owner;
    private final BiFunction<BlockEntity, ServerLevel, String> nbt;

    private Observer(String loader, String loaderVersion, String session, ProcessHandle owner,
                     BiFunction<BlockEntity, ServerLevel, String> nbt) {
        this.loader = loader;
        this.loaderVersion = loaderVersion;
        this.session = session;
        this.owner = owner;
        this.nbt = nbt;
    }

    static void register(CommandDispatcher<CommandSourceStack> dispatcher, String loader,
                         String loaderVersion, BiFunction<BlockEntity, ServerLevel, String> nbt) {
        if (!"1".equals(System.getenv("DYNAMICX_REHEARSAL_ENABLE_EXECUTION")) ||
            !"1".equals(System.getenv("DYNAMICX_REHEARSAL_LOOPBACK_ONLY"))) return;
        String session = System.getenv("DYNAMICX_REHEARSAL_SESSION_ID");
        String root = System.getenv("DYNAMICX_REHEARSAL_OWNED_ROOT");
        ProcessHandle parent = ProcessHandle.current().parent().orElse(null);
        if (session == null || !session.matches("[a-f0-9]{48}") || root == null || parent == null) return;
        try {
            Path dir = Path.of(root).toRealPath();
            Path marker = dir.resolve(".dynamicx-rehearsal-owned.json");
            if (!dir.equals(Path.of("").toRealPath()) || !dir.getFileName().toString().startsWith("dynamicx-rehearsal-") ||
                !Files.isRegularFile(marker, LinkOption.NOFOLLOW_LINKS) || Files.size(marker) > 4096) return;
            JsonObject identity = JsonParser.parseString(Files.readString(marker)).getAsJsonObject();
            if (identity.get("schemaVersion").getAsInt() != 1 || !session.equals(identity.get("sessionId").getAsString()) ||
                identity.get("ownerPid").getAsLong() != parent.pid() || !parent.isAlive()) return;
        } catch (IOException | RuntimeException invalidOwner) {
            return;
        }
        Observer observer = new Observer(loader, loaderVersion, session, parent, nbt);
        dispatcher.register(Commands.literal("dxrehearsal").requires(observer::allowed)
            .then(Commands.literal("hello").executes(ctx -> observer.hello(ctx.getSource())))
            .then(Commands.literal("tick").executes(ctx -> observer.tick(ctx.getSource())))
            .then(Commands.literal("block")
                .then(Commands.argument("x", IntegerArgumentType.integer(-30000000, 30000000))
                .then(Commands.argument("y", IntegerArgumentType.integer(-64, 319))
                .then(Commands.argument("z", IntegerArgumentType.integer(-30000000, 30000000))
                    .executes(ctx -> observer.block(ctx.getSource(), new BlockPos(
                        IntegerArgumentType.getInteger(ctx, "x"), IntegerArgumentType.getInteger(ctx, "y"),
                        IntegerArgumentType.getInteger(ctx, "z")))))))));
    }

    private boolean allowed(CommandSourceStack source) {
        return owner.isAlive() && source.getServer().isDedicatedServer() && source.hasPermission(4) &&
            source.getEntity() == null && "Rcon".equals(source.getTextName());
    }

    private int reply(CommandSourceStack source, String op, JsonObject result) {
        result.addProperty("op", op);
        result.addProperty("sessionId", session);
        result.addProperty("tick", source.getServer().overworld().getGameTime());
        byte[] bytes = result.toString().getBytes(StandardCharsets.UTF_8);
        if (bytes.length > 128 * 1024) {
            source.sendFailure(Component.literal("DynamicX observation exceeds 128 KiB"));
            return 0;
        }
        // ASCII keeps RCON's fixed-size response fragments independent of UTF-8 code points.
        String response = "DX1:" + Base64.getEncoder().encodeToString(bytes);
        source.sendSuccess(() -> Component.literal(response), false);
        return 1;
    }

    private int hello(CommandSourceStack source) {
        JsonObject result = new JsonObject();
        result.addProperty("protocolVersion", 1);
        result.addProperty("processId", ProcessHandle.current().pid());
        result.addProperty("pluginName", "DynamicXJavaRehearsal");
        result.addProperty("pluginVersion", "1.0.0");
        result.addProperty("gameVersion", source.getServer().getServerVersion());
        result.addProperty("loader", loader);
        result.addProperty("loaderVersion", loaderVersion);
        JsonObject capabilities = new JsonObject();
        capabilities.addProperty("blockObservation", true);
        capabilities.addProperty("tickObservation", true);
        capabilities.addProperty("blockEntityNbt", true);
        capabilities.addProperty("stepping", false);
        result.add("capabilities", capabilities);
        return reply(source, "hello", result);
    }

    private int tick(CommandSourceStack source) {
        return reply(source, "tick", new JsonObject());
    }

    private static <T extends Comparable<T>> String value(BlockState state, Property<T> property) {
        return property.getName(state.getValue(property));
    }

    private int block(CommandSourceStack source, BlockPos pos) {
        ServerLevel level = source.getServer().overworld();
        JsonObject result = new JsonObject();
        result.addProperty("dimension", 0);
        result.addProperty("x", pos.getX());
        result.addProperty("y", pos.getY());
        result.addProperty("z", pos.getZ());
        if (!level.hasChunkAt(pos)) {
            result.addProperty("errorCode", "CHUNK_UNLOADED");
            return reply(source, "block", result);
        }
        BlockState state = level.getBlockState(pos);
        result.addProperty("typeName", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
        JsonObject states = new JsonObject();
        for (Property<?> property : state.getProperties()) states.addProperty(property.getName(), value(state, property));
        result.add("states", states);
        BlockEntity entity = level.getBlockEntity(pos);
        if (entity != null) result.addProperty("nbt", nbt.apply(entity, level));
        return reply(source, "block", result);
    }
}
