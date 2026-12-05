import java.util.List;
import org.hl7.fhir.utilities.TimeTracker;
import org.hl7.fhir.utilities.VersionUtilities;
import org.hl7.fhir.validation.ValidationEngine;
import org.hl7.fhir.validation.service.PassiveExpiringSessionCache;
import org.hl7.fhir.validation.service.ValidationService;
import org.hl7.fhir.validation.service.ValidatorWatchMode;
import org.hl7.fhir.validation.service.model.ValidationContext;

/**
 * P7-T1: the HL7 FHIR validator's own validation path, as its command line runs it for
 * "-version 4.0.1 -output <file> <files...>": ValidationService.initializeValidator with the FHIR R4 core package and
 * the default terminology server, then ValidationService.validateSources. Kept to that sequence so the result is the
 * validator's, not ours; the command-line module is not published to Maven Central after 5.0.0, the library is.
 * Usage: java -cp <classpath> Validate.java <output.json> <file>...
 */
public class Validate {
  @SuppressWarnings("deprecation")   // the command line's own entry points
  public static void main(String[] args) throws Exception {
    if (args.length < 2) throw new IllegalArgumentException("usage: Validate <output.json> <file>...");
    String version = "4.0.1";
    ValidationContext context = new ValidationContext().setSv(version).setOutput(args[0]).setSources(List.of(args).subList(1, args.length));
    String definitions = VersionUtilities.packageForVersion(version) + "#" + VersionUtilities.getCurrentVersion(version);
    TimeTracker tt = new TimeTracker();
    ValidationService service = new ValidationService(new PassiveExpiringSessionCache());
    ValidationEngine engine = service.initializeValidator(context, definitions, tt);
    System.out.println("Terminology server: " + context.getTxServer() + "; definitions: " + definitions);
    service.validateSources(context, engine, ValidatorWatchMode.NONE, 1000, 1000);
  }
}
