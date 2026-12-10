import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.ModifiersTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TaskEvent;
import com.sun.source.util.TaskListener;
import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.StringWriter;
import java.io.Writer;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.lang.model.element.Modifier;
import javax.tools.JavaCompiler;
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

/**
 * A compiler that stays loaded between students' runs, so a compile takes tens
 * of milliseconds instead of the half second a fresh javac needs.
 *
 * It runs inside the sandbox with its work folder at args[0] and reads one
 * request per line on stdin: "<job> <dir>". It compiles <dir>/Source.java.txt
 * into <dir>/classes, writes javac's error messages to <dir>/errors.txt
 * and answers one line on stdout:
 *
 *   <job> OK <main class>    compiled; the class whose main method to run
 *   <job> ERROR              compile errors, see errors.txt
 *   <job> NOMAIN             compiled, but no class has public static void main(String[])
 *   <job> MANYMAIN <a>,<b>   compiled, more than one class has main and none is public
 *   <job> FAILED <reason>    the compiler itself failed on this source
 *
 * Annotation processing is off, so compiling never runs any code from the
 * source.
 */
public final class CompileServer {
    private static final Pattern NAME = Pattern.compile("[a-z0-9-]{1,64}");
    private static final int MAX_ERRORS = 20;
    private static final int MAX_ERROR_CHARS = 16 * 1024;
    private static final String DEFAULT_CLASS = "Main";

    private CompileServer() {}

    public static void main(String[] args) throws IOException {
        if (args.length != 1) {
            throw new IllegalArgumentException("Usage: CompileServer <work folder>");
        }
        Path root = Path.of(args[0]);
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) {
            throw new IllegalStateException("No Java compiler: a full JDK is needed, not a JRE");
        }
        PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        out.println("READY");
        String line;
        while ((line = in.readLine()) != null) {
            String[] parts = line.split(" ", -1);
            if (parts.length != 2 || !NAME.matcher(parts[0]).matches() || !NAME.matcher(parts[1]).matches()) {
                out.println("- FAILED bad request");
                continue;
            }
            String reply;
            try {
                reply = compile(compiler, root.resolve(parts[1]));
            } catch (Exception | StackOverflowError | OutOfMemoryError e) {
                // A pathological source (deep nesting, huge constants) must
                // fail that one compile, not the server.
                reply = "FAILED " + e.getClass().getSimpleName();
            }
            out.println(parts[0] + " " + reply);
        }
    }

    private static String compile(JavaCompiler compiler, Path dir) throws IOException {
        String source = Files.readString(dir.resolve("Source.java.txt"), StandardCharsets.UTF_8);
        Path classes = dir.resolve("classes");

        try (StandardJavaFileManager files = compiler.getStandardFileManager(null, Locale.ENGLISH, StandardCharsets.UTF_8)) {
            // First pass: find the public class's name, because javac insists
            // that a public class X is in a file called X.java.
            JavacTask probe = task(compiler, files, new Source(DEFAULT_CLASS, source), Writer.nullWriter(), classes);
            String fileClass = DEFAULT_CLASS;
            for (CompilationUnitTree unit : probe.parse()) {
                for (Tree type : unit.getTypeDecls()) {
                    if (type instanceof ClassTree c && isPublic(c.getModifiers())) {
                        fileClass = c.getSimpleName().toString();
                        break;
                    }
                }
            }

            // javac prints its errors to this writer exactly as on the command line.
            StringWriter errors = new StringWriter();
            JavacTask task = task(compiler, files, new Source(fileClass, source), errors, classes);
            List<String> mains = new ArrayList<>();
            List<String> publicMains = new ArrayList<>();
            // Look for main as soon as the source is parsed: generating code
            // rewrites the trees.
            task.addTaskListener(new TaskListener() {
                @Override
                public void finished(TaskEvent event) {
                    if (event.getKind() != TaskEvent.Kind.PARSE) return;
                    for (Tree type : event.getCompilationUnit().getTypeDecls()) {
                        if (type instanceof ClassTree c && hasMain(c)) {
                            mains.add(c.getSimpleName().toString());
                            if (isPublic(c.getModifiers())) publicMains.add(c.getSimpleName().toString());
                        }
                    }
                }
            });
            boolean compiled = task.call();
            String text = errors.toString();
            if (text.length() > MAX_ERROR_CHARS) text = text.substring(0, MAX_ERROR_CHARS) + "\n...\n";
            Files.writeString(dir.resolve("errors.txt"), text, StandardCharsets.UTF_8);
            if (!compiled) return "ERROR";
            if (mains.isEmpty()) return "NOMAIN";
            if (mains.size() == 1) return "OK " + mains.get(0);
            if (publicMains.size() == 1) return "OK " + publicMains.get(0);
            return "MANYMAIN " + String.join(",", mains);
        }
    }

    private static JavacTask task(JavaCompiler compiler, StandardJavaFileManager files, Source source,
                                  Writer errors, Path classes) {
        List<String> options = List.of(
            "-proc:none", "-implicit:none", "-Xlint:none", "-nowarn",
            "-encoding", "UTF-8", "-Xmaxerrs", Integer.toString(MAX_ERRORS),
            "-d", classes.toString());
        return (JavacTask) compiler.getTask(errors, files, null, options, null, List.of(source));
    }

    private static boolean isPublic(ModifiersTree modifiers) {
        return modifiers.getFlags().contains(Modifier.PUBLIC);
    }

    private static boolean hasMain(ClassTree type) {
        for (Tree member : type.getMembers()) {
            if (!(member instanceof MethodTree m) || !m.getName().contentEquals("main")) continue;
            var flags = m.getModifiers().getFlags();
            if (!flags.contains(Modifier.PUBLIC) || !flags.contains(Modifier.STATIC)) continue;
            if (m.getReturnType() == null || !m.getReturnType().toString().equals("void")) continue;
            List<? extends VariableTree> params = m.getParameters();
            if (params.size() != 1) continue;
            // getType() is null for a parameter written without a type.
            Tree paramTypeTree = params.get(0).getType();
            if (paramTypeTree == null) continue;
            String paramType = paramTypeTree.toString().replace(" ", "");
            if (paramType.equals("String[]") || paramType.equals("java.lang.String[]")
                || paramType.equals("String...") || paramType.equals("java.lang.String...")) {
                return true;
            }
        }
        return false;
    }

    /** The student's source, kept in memory under the file name javac expects. */
    private static final class Source extends SimpleJavaFileObject {
        private final String text;

        Source(String className, String text) {
            super(URI.create("string:///" + className + ".java"), Kind.SOURCE);
            this.text = text;
        }

        @Override
        public CharSequence getCharContent(boolean ignoreEncodingErrors) {
            return text;
        }

        @Override
        public String getName() {
            // javac starts each error with this, as in "Marks.java:3: error: ...".
            return Path.of(toUri().getPath()).getFileName().toString();
        }
    }
}
