package review;

import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.lang.reflect.Proxy;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.jar.JarFile;

// The actual signed Minecraft protocol class is used unchanged. Only game-command
// execution is stubbed: this verifies protocol compatibility, NOT a game world.
// A named package is mandatory: Minecraft's obfuscated default package is signed.
public final class OfficialRconProbe {
    private static List<URL> extract(Path original, Path scratch) throws Exception {
        List<URL> jars = new ArrayList<>();
        try (JarFile bundle = new JarFile(original.toFile(), true)) {
            for (String kind : List.of("versions", "libraries")) {
                var manifest = bundle.getJarEntry("META-INF/" + kind + ".list");
                if (manifest == null) throw new IOException("Missing original bundle " + kind + ".list");
                String text;
                try (var input = bundle.getInputStream(manifest)) {
                    text = new String(input.readAllBytes(), StandardCharsets.UTF_8);
                }
                for (String line : text.lines().filter(value -> !value.isBlank()).toList()) {
                    String[] fields = line.split("\\t");
                    if (fields.length != 3) throw new IOException("Invalid bundle manifest line");
                    String name = "META-INF/" + kind + "/" + fields[2];
                    Path destination = scratch.resolve(name).normalize();
                    if (!destination.startsWith(scratch) || !name.endsWith(".jar")) {
                        throw new IOException("Invalid bundle jar path");
                    }
                    var entry = bundle.getJarEntry(name);
                    if (entry == null) throw new IOException("Missing original nested jar " + name);
                    byte[] bytes;
                    try (var input = bundle.getInputStream(entry)) { bytes = input.readAllBytes(); }
                    String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
                    if (!digest.equalsIgnoreCase(fields[0])) throw new IOException("Original jar digest mismatch: " + name);
                    Files.createDirectories(destination.getParent());
                    // Preserve complete original jar bytes, including all signatures/classes.
                    Files.write(destination, bytes);
                    jars.add(destination.toUri().toURL());
                }
            }
        }
        return jars;
    }

    public static void main(String[] args) throws Exception {
        Path original = Path.of(args[0]).toRealPath();
        Path scratch = Path.of(args[1]).toRealPath();
        List<URL> jars = extract(original, scratch);
        Set<Socket> clients = ConcurrentHashMap.newKeySet();
        List<Thread> workers = new ArrayList<>();
        AtomicInteger commands = new AtomicInteger();
        AtomicInteger connections = new AtomicInteger();
        try (URLClassLoader loader = new URLClassLoader(jars.toArray(URL[]::new), ClassLoader.getPlatformClassLoader());
             ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))) {
            Thread.currentThread().setContextClassLoader(loader);
            Class<?> protocol = Class.forName("avj", true, loader); // official Minecraft 1.21.1 RconClient
            Constructor<?> constructor = null;
            for (Constructor<?> candidate : protocol.getDeclaredConstructors()) {
                Class<?>[] types = candidate.getParameterTypes();
                if (types.length == 3 && types[0].isInterface() && types[1] == String.class && types[2] == Socket.class) constructor = candidate;
            }
            if (constructor == null || !Runnable.class.isAssignableFrom(protocol)) throw new IllegalStateException("Unexpected official RconClient signature");
            constructor.setAccessible(true);
            Constructor<?> create = constructor;
            Object callback = Proxy.newProxyInstance(loader, new Class<?>[]{constructor.getParameterTypes()[0]}, (proxy, method, values) -> {
                if (method.getDeclaringClass() == Object.class) {
                    return switch (method.getName()) {
                        case "toString" -> "review protocol-only command callback";
                        case "hashCode" -> System.identityHashCode(proxy);
                        case "equals" -> proxy == values[0];
                        default -> null;
                    };
                }
                if (method.getReturnType() == String.class && values != null && values.length == 1 && values[0] instanceof String command) {
                    commands.incrementAndGet();
                    System.out.println("PROBE_COMMAND bytes=" + command.getBytes(StandardCharsets.UTF_8).length);
                    if (command.isEmpty()) return "Unknown or incomplete command";
                    if (command.equals("time query gametime")) return "The time is 12345";
                    if (command.equals("multipart")) return "x".repeat(9000);
                    return "bytes=" + command.getBytes(StandardCharsets.UTF_8).length;
                }
                if (method.getReturnType() == String.class) return "review";
                if (method.getReturnType() == String[].class) return new String[0];
                if (method.getReturnType() == int.class) return 0;
                if (method.getReturnType() == boolean.class) return false;
                return null;
            });
            Thread accept = new Thread(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket socket = server.accept();
                        clients.add(socket);
                        int connection = connections.incrementAndGet();
                        Object client = create.newInstance(callback, "private-password", socket);
                        // GenericThread.start sets this state in the game. Run the original
                        // Runnable in a directly owned thread without starting a game server.
                        int runningFields = 0;
                        for (Class<?> base = protocol.getSuperclass(); base != Object.class; base = base.getSuperclass()) {
                            for (Field field : base.getDeclaredFields()) {
                                if (field.getType() == boolean.class && Modifier.isVolatile(field.getModifiers()) && !Modifier.isStatic(field.getModifiers())) {
                                    field.setAccessible(true);
                                    field.setBoolean(client, true);
                                    runningFields++;
                                }
                            }
                        }
                        if (runningFields != 1) throw new IllegalStateException("Unexpected GenericThread running state");
                        Thread worker = new Thread(() -> {
                            try { ((Runnable) client).run(); }
                            finally {
                                clients.remove(socket);
                                try { socket.close(); } catch (IOException ignored) {}
                                System.out.println("PROBE_CONNECTION_CLOSED id=" + connection);
                            }
                        }, "review-rcon-" + connection);
                        worker.setContextClassLoader(loader);
                        synchronized (workers) { workers.add(worker); }
                        worker.start();
                    } catch (Exception error) {
                        if (!server.isClosed()) { error.printStackTrace(); System.exit(2); }
                    }
                }
            }, "review-rcon-accept");
            accept.setDaemon(true);
            accept.start();
            Object[] signers = protocol.getSigners();
            if (signers == null || signers.length == 0) throw new IllegalStateException("Expected original signed Minecraft class");
            System.out.println("PROBE_READY port=" + server.getLocalPort() + " class=" + protocol.getName() + " signers=" + signers.length + " jars=" + jars.size());
            try { while (System.in.read() != -1) {} }
            finally {
                server.close();
                for (Socket client : clients) try { client.close(); } catch (IOException ignored) {}
                accept.join(2000);
                synchronized (workers) { for (Thread worker : workers) worker.join(2000); }
            }
            System.out.println("PROBE_DONE commands=" + commands.get() + " connections=" + connections.get());
        }
    }
}
